/**
 * Browser Session
 *
 * Represents a single browser session for NotebookLM interactions.
 *
 * Features:
 * - Human-like question typing
 * - Streaming response detection
 * - Auto-login on session expiry
 * - Session activity tracking
 * - Chat history reset
 *
 * Based on the Python implementation from browser_session.py
 */

import type { BrowserContext, Locator, Page } from "patchright";
import { SharedContextManager } from "./shared-context-manager.js";
import { AuthManager } from "../auth/auth-manager.js";
import { humanType, randomDelay } from "../utils/stealth-utils.js";
import {
  waitForLatestAnswer,
  snapshotAllResponses,
} from "../utils/page-utils.js";
import { CONFIG } from "../config.js";
import { log } from "../utils/logger.js";
import type { SessionInfo, ProgressCallback } from "../types.js";
import { RateLimitError } from "../errors.js";

interface ReplaceBundleSourceOptions {
  sourceName: string;
  removeExisting: boolean;
}

interface ReplaceBundleSourceResult {
  removedSources: number;
  sourceDetected: boolean;
}

export class BrowserSession {
  public readonly sessionId: string;
  public readonly notebookUrl: string;
  public readonly createdAt: number;
  public lastActivity: number;
  public messageCount: number;

  private context!: BrowserContext;
  private sharedContextManager: SharedContextManager;
  private authManager: AuthManager;
  private page: Page | null = null;
  private initialized: boolean = false;

  constructor(
    sessionId: string,
    sharedContextManager: SharedContextManager,
    authManager: AuthManager,
    notebookUrl: string
  ) {
    this.sessionId = sessionId;
    this.sharedContextManager = sharedContextManager;
    this.authManager = authManager;
    this.notebookUrl = notebookUrl;
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
    this.messageCount = 0;

    log.info(`🆕 BrowserSession ${sessionId} created`);
  }

  /**
   * Initialize the session by creating a page and navigating to the notebook
   */
  async init(): Promise<void> {
    if (this.initialized) {
      log.warning(`⚠️  Session ${this.sessionId} already initialized`);
      return;
    }

    log.info(`🚀 Initializing session ${this.sessionId}...`);

    try {
      // Ensure a valid shared context
      this.context = await this.sharedContextManager.getOrCreateContext();

      // Create new page (tab) in the shared context (with auto-recovery)
      try {
        this.page = await this.context.newPage();
      } catch (e: any) {
        const msg = String(e?.message || e);
        if (/has been closed|Target .* closed|Browser has been closed|Context .* closed/i.test(msg)) {
          log.warning("  ♻️  Context was closed. Recreating and retrying newPage...");
          this.context = await this.sharedContextManager.getOrCreateContext();
          this.page = await this.context.newPage();
        } else {
          throw e;
        }
      }
      log.success(`  ✅ Created new page`);

      // Navigate to notebook
      log.info(`  🌐 Navigating to: ${this.notebookUrl}`);
      await this.page.goto(this.notebookUrl, {
        waitUntil: "domcontentloaded",
        timeout: CONFIG.browserTimeout,
      });

      // Wait for page to stabilize
      await randomDelay(2000, 3000);

      // Check if we need to login
      const isAuthenticated = await this.authManager.validateCookiesExpiry(
        this.context
      );

      if (!isAuthenticated) {
        log.warning(`  🔑 Session ${this.sessionId} needs authentication`);
        const loginSuccess = await this.ensureAuthenticated();
        if (!loginSuccess) {
          throw new Error("Failed to authenticate session");
        }
      } else {
        log.success(`  ✅ Session already authenticated`);
      }

      // CRITICAL: Restore sessionStorage from saved state
      // This is essential for maintaining Google session state!
      log.info(`  🔄 Restoring sessionStorage...`);
      const sessionData = await this.authManager.loadSessionStorage();
      if (sessionData) {
        const entryCount = Object.keys(sessionData).length;
        if (entryCount > 0) {
          await this.restoreSessionStorage(sessionData, entryCount);
        } else {
          log.info(`  ℹ️  SessionStorage empty (fresh session)`);
        }
      } else {
        log.info(`  ℹ️  No saved sessionStorage found (fresh session)`);
      }

      // Wait for NotebookLM interface to load
      log.info(`  ⏳ Waiting for NotebookLM interface...`);
      await this.waitForNotebookLMReady();

      this.initialized = true;
      this.updateActivity();
      log.success(`✅ Session ${this.sessionId} initialized successfully`);
    } catch (error) {
      log.error(`❌ Failed to initialize session ${this.sessionId}: ${error}`);
      if (this.page) {
        await this.page.close();
        this.page = null;
      }
      throw error;
    }
  }

  /**
   * Wait for NotebookLM interface to be ready
   *
   * IMPORTANT: Matches Python implementation EXACTLY!
   * - Uses SPECIFIC selectors (textarea.query-box-input)
   * - Checks ONLY for "visible" state (NOT disabled!)
   * - NO placeholder checks (let NotebookLM handle that!)
   *
   * Based on Python _wait_for_ready() from browser_session.py:104-113
   */
  private async waitForNotebookLMReady(): Promise<void> {
    if (!this.page) {
      throw new Error("Page not initialized");
    }

    try {
      // PRIMARY: Exact Python selector - textarea.query-box-input
      log.info("  ⏳ Waiting for chat input (textarea.query-box-input)...");
      await this.page.waitForSelector("textarea.query-box-input", {
        timeout: 10000, // Python uses 10s timeout
        state: "visible", // ONLY check visibility (NO disabled check!)
      });
      log.success("  ✅ Chat input ready!");
    } catch {
      // FALLBACK: Python alternative selector
      try {
        log.info("  ⏳ Trying fallback selector (aria-label)...");
        await this.page.waitForSelector('textarea[aria-label="Feld für Anfragen"]', {
          timeout: 5000, // Python uses 5s for fallback
          state: "visible",
        });
        log.success("  ✅ Chat input ready (fallback)!");
      } catch (error) {
        log.error(`  ❌ NotebookLM interface not ready: ${error}`);
        throw new Error(
          "Could not find NotebookLM chat input. " +
          "Please ensure the notebook page has loaded correctly."
        );
      }
    }
  }

  private isPageClosedSafe(): boolean {
    if (!this.page) return true;
    const p: any = this.page as any;
    try {
      if (typeof p.isClosed === 'function') {
        if (p.isClosed()) return true;
      }
      // Accessing URL should be safe; if page is gone, this may throw
      void this.page.url();
      return false;
    } catch {
      return true;
    }
  }

  /**
   * Ensure the session is authenticated, perform auto-login if needed
   */
  private async ensureAuthenticated(): Promise<boolean> {
    if (!this.page) {
      throw new Error("Page not initialized");
    }

    log.info(`🔑 Checking authentication for session ${this.sessionId}...`);

    // Check cookie validity
    const isValid = await this.authManager.validateCookiesExpiry(this.context);

    if (isValid) {
      log.success(`  ✅ Cookies valid`);
      return true;
    }

    log.warning(`  ⚠️  Cookies expired or invalid`);

    // Try to get valid auth state
    const statePath = await this.authManager.getValidStatePath();

    if (statePath) {
      // Load saved state
      log.info(`  📂 Loading auth state from: ${statePath}`);
      await this.authManager.loadAuthState(this.context, statePath);

      // Reload page to apply new auth
      log.info(`  🔄 Reloading page...`);
      await (this.page as Page).reload({ waitUntil: "domcontentloaded" });
      await randomDelay(2000, 3000);

      // Check if it worked
      const nowValid = await this.authManager.validateCookiesExpiry(
        this.context
      );
      if (nowValid) {
        log.success(`  ✅ Auth state loaded successfully`);
        return true;
      }
    }

    // Need fresh login
    log.warning(`  🔑 Fresh login required`);

    if (CONFIG.autoLoginEnabled) {
      log.info(`  🤖 Attempting auto-login...`);
      const loginSuccess = await this.authManager.loginWithCredentials(
        this.context,
        this.page,
        CONFIG.loginEmail,
        CONFIG.loginPassword
      );

      if (loginSuccess) {
        log.success(`  ✅ Auto-login successful`);
        // Navigate back to notebook
        await this.page.goto(this.notebookUrl, {
          waitUntil: "domcontentloaded",
        });
        await randomDelay(2000, 3000);
        return true;
      } else {
        log.error(`  ❌ Auto-login failed`);
        return false;
      }
    } else {
      log.error(
        `  ❌ Auto-login disabled and no valid auth state - manual login required`
      );
      return false;
    }
  }

  private getOriginFromUrl(url: string): string | null {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  }

  /**
   * Safely restore sessionStorage when the page is on the expected origin
   */
  private async restoreSessionStorage(
    sessionData: Record<string, string>,
    entryCount: number
  ): Promise<void> {
    if (!this.page) {
      log.warning(`  ⚠️  Cannot restore sessionStorage without an active page`);
      return;
    }

    const targetOrigin = this.getOriginFromUrl(this.notebookUrl);
    if (!targetOrigin) {
      log.warning(`  ⚠️  Unable to determine target origin for sessionStorage restore`);
      return;
    }

    let restored = false;

    const applyToPage = async (): Promise<boolean> => {
      if (!this.page) {
        return false;
      }

      const currentOrigin = this.getOriginFromUrl(this.page.url());
      if (currentOrigin !== targetOrigin) {
        return false;
      }

      try {
        await this.page.evaluate((data) => {
          for (const [key, value] of Object.entries(data)) {
            // @ts-expect-error - sessionStorage exists in browser context
            sessionStorage.setItem(key, value);
          }
        }, sessionData);
        restored = true;
        log.success(`  ✅ SessionStorage restored: ${entryCount} entries`);
        return true;
      } catch (error) {
        log.warning(`  ⚠️  Failed to restore sessionStorage: ${error}`);
        return false;
      }
    };

    if (await applyToPage()) {
      return;
    }

    log.info(`  ⏳ Waiting for NotebookLM origin before restoring sessionStorage...`);

    const handleNavigation = async () => {
      if (restored) {
        return;
      }

      if (await applyToPage()) {
        this.page?.off("framenavigated", handleNavigation);
      }
    };

    this.page.on("framenavigated", handleNavigation);
  }

  /**
   * Ask a question to NotebookLM
   */
  async ask(question: string, sendProgress?: ProgressCallback): Promise<string> {
    const askOnce = async (): Promise<string> => {
      if (!this.initialized || !this.page || this.isPageClosedSafe()) {
        log.warning(`  ℹ️  Session not initialized or page missing → re-initializing...`);
        await this.init();
      }

      log.info(`💬 [${this.sessionId}] Asking: "${question.substring(0, 100)}..."`);
      const page = this.page!;
      // Ensure we're still authenticated
      await sendProgress?.("Verifying authentication...", 2, 5);
      const isAuth = await this.authManager.validateCookiesExpiry(this.context);
      if (!isAuth) {
        log.warning(`  🔑 Session expired, re-authenticating...`);
        await sendProgress?.("Re-authenticating session...", 2, 5);
        const reAuthSuccess = await this.ensureAuthenticated();
        if (!reAuthSuccess) {
          throw new Error("Failed to re-authenticate session");
        }
      }

      // Snapshot existing responses BEFORE asking
      log.info(`  📸 Snapshotting existing responses...`);
      const existingResponses = await snapshotAllResponses(page);
      log.success(`  ✅ Captured ${existingResponses.length} existing responses`);

      // Find the chat input
      const inputSelector = await this.findChatInput();
      if (!inputSelector) {
        throw new Error(
          "Could not find visible chat input element. " +
          "Please check if the notebook page has loaded correctly."
        );
      }

      log.info(`  ⌨️  Typing question with human-like behavior...`);
      await sendProgress?.("Typing question with human-like behavior...", 2, 5);
      await humanType(page, inputSelector, question, {
        withTypos: true,
        wpm: Math.max(CONFIG.typingWpmMin, CONFIG.typingWpmMax),
      });

      // Small pause before submitting
      await randomDelay(500, 1000);

      // Submit the question (Enter key)
      log.info(`  📤 Submitting question...`);
      await sendProgress?.("Submitting question...", 3, 5);
      await page.keyboard.press("Enter");

      // Small pause after submit
      await randomDelay(1000, 1500);

      // Wait for the response with streaming detection
      log.info(`  ⏳ Waiting for response (with streaming detection)...`);
      await sendProgress?.("Waiting for NotebookLM response (streaming detection active)...", 3, 5);
      const answer = await waitForLatestAnswer(page, {
        question,
        timeoutMs: 120000, // 2 minutes
        pollIntervalMs: 1000,
        ignoreTexts: existingResponses,
        debug: false,
      });

      if (!answer) {
        throw new Error("Timeout waiting for response from NotebookLM");
      }

      // Check for rate limit errors AFTER receiving answer
      log.info(`  🔍 Checking for rate limit errors...`);
      if (await this.detectRateLimitError()) {
        throw new RateLimitError(
          "NotebookLM rate limit reached (50 queries/day for free accounts)"
        );
      }

      // Update session stats
      this.messageCount++;
      this.updateActivity();

      log.success(
        `✅ [${this.sessionId}] Received answer (${answer.length} chars, ${this.messageCount} total messages)`
      );

      return answer;
    };

    try {
      return await askOnce();
    } catch (error: any) {
      const msg = String(error?.message || error);
      if (/has been closed|Target .* closed|Browser has been closed|Context .* closed/i.test(msg)) {
        log.warning(`  ♻️  Detected closed page/context. Recovering session and retrying ask...`);
        try {
          this.initialized = false;
          if (this.page) { try { await this.page.close(); } catch {} }
          this.page = null;
          await this.init();
          return await askOnce();
        } catch (e2) {
          log.error(`❌ Recovery failed: ${e2}`);
          throw e2;
        }
      }
      log.error(`❌ [${this.sessionId}] Failed to ask question: ${msg}`);
      throw error;
    }
  }

  /**
   * Replace a single bundle source in the current notebook.
   * Removes matching sources first (optional), then uploads the provided local file.
   */
  async replaceBundleSource(
    bundlePath: string,
    options: ReplaceBundleSourceOptions,
    sendProgress?: ProgressCallback
  ): Promise<ReplaceBundleSourceResult> {
    const runOnce = async (): Promise<ReplaceBundleSourceResult> => {
      if (!this.initialized || !this.page || this.isPageClosedSafe()) {
        log.warning(`  ℹ️  Session not initialized or page missing → re-initializing...`);
        await this.init();
      }

      const page = this.page!;
      const targetSourceName = options.sourceName.trim();
      let removedSources = 0;

      log.info(`🔄 [${this.sessionId}] Replacing bundle source "${targetSourceName}"`);

      await sendProgress?.("Verifying authentication...", 3, 10);
      const isAuth = await this.authManager.validateCookiesExpiry(this.context);
      if (!isAuth) {
        log.warning(`  🔑 Session expired, re-authenticating...`);
        await sendProgress?.("Re-authenticating session...", 3, 10);
        const reAuthSuccess = await this.ensureAuthenticated();
        if (!reAuthSuccess) {
          throw new Error("Failed to re-authenticate session");
        }
      }

      await sendProgress?.("Opening notebook for source management...", 4, 10);
      await page.goto(this.notebookUrl, {
        waitUntil: "domcontentloaded",
        timeout: CONFIG.browserTimeout,
      });
      await randomDelay(1000, 1800);
      await this.waitForNotebookLMReady();

      if (options.removeExisting) {
        await sendProgress?.("Removing existing bundle source if present...", 5, 10);
        removedSources = await this.removeMatchingSourcesByName(targetSourceName);
      }

      await sendProgress?.("Opening source upload flow...", 6, 10);
      const uploadTriggered = await this.triggerSourceUpload(bundlePath);
      if (!uploadTriggered) {
        throw new Error(
          "Could not trigger NotebookLM upload flow. " +
          "Run with show_browser=true once and verify the Add Source UI is visible."
        );
      }

      await sendProgress?.("Waiting for source to appear in notebook...", 8, 10);
      const sourceDetected = await this.waitForSourceByName(targetSourceName, 45000);
      if (!sourceDetected) {
        log.warning(
          `⚠️  Source upload triggered, but "${targetSourceName}" was not detected in UI within timeout`
        );
      }

      this.updateActivity();
      log.success(
        `✅ [${this.sessionId}] Bundle source replacement complete (removed=${removedSources}, detected=${sourceDetected})`
      );

      return {
        removedSources,
        sourceDetected,
      };
    };

    try {
      return await runOnce();
    } catch (error: any) {
      const msg = String(error?.message || error);
      if (/has been closed|Target .* closed|Browser has been closed|Context .* closed/i.test(msg)) {
        log.warning(`  ♻️  Detected closed page/context during source replacement. Recovering and retrying...`);
        this.initialized = false;
        if (this.page) {
          try {
            await this.page.close();
          } catch {
            // ignore close errors during recovery
          }
        }
        this.page = null;
        await this.init();
        return await runOnce();
      }
      throw error;
    }
  }

  private async removeMatchingSourcesByName(sourceName: string): Promise<number> {
    let removed = 0;
    const maxRemovals = 20;

    for (let i = 0; i < maxRemovals; i++) {
      const didRemove = await this.removeSingleSourceByName(sourceName);
      if (!didRemove) {
        break;
      }
      removed++;
      await randomDelay(300, 700);
    }

    if (removed > 0) {
      log.info(`  🧹 Removed ${removed} existing source(s) matching "${sourceName}"`);
    } else {
      log.info(`  ℹ️  No existing source matched "${sourceName}"`);
    }

    return removed;
  }

  private async removeSingleSourceByName(sourceName: string): Promise<boolean> {
    if (!this.page) {
      return false;
    }

    const page = this.page;
    const sourceRegex = new RegExp(this.escapeRegExp(sourceName), "i");
    const panelSelectors = [
      "[data-testid*='source' i]",
      "[aria-label*='source' i]",
      "aside",
      "body",
    ];

    for (const panelSelector of panelSelectors) {
      const panel = page.locator(panelSelector).first();
      const panelVisible =
        panelSelector === "body" || (await panel.isVisible().catch(() => false));
      if (!panelVisible) {
        continue;
      }

      const labels = panel.getByText(sourceRegex);
      const labelCount = Math.min(await labels.count(), 10);

      for (let index = 0; index < labelCount; index++) {
        const anchor = labels.nth(index);
        const anchorVisible = await anchor.isVisible().catch(() => false);
        if (!anchorVisible) {
          continue;
        }

        const removed = await this.tryRemoveSourceFromAnchor(anchor);
        if (removed) {
          return true;
        }
      }
    }

    return false;
  }

  private async tryRemoveSourceFromAnchor(anchor: Locator): Promise<boolean> {
    if (!this.page) {
      return false;
    }

    const rowCandidates = [
      "xpath=ancestor::*[@role='listitem'][1]",
      "xpath=ancestor::li[1]",
      "xpath=ancestor::article[1]",
      "xpath=ancestor::*[contains(@class,'source')][1]",
      "xpath=ancestor::div[1]",
    ];

    for (const rowSelector of rowCandidates) {
      const row = anchor.locator(rowSelector).first();
      const rowVisible = await row.isVisible().catch(() => false);
      if (!rowVisible) {
        continue;
      }

      const menuSelectors = [
        "button[aria-label*='more' i]",
        "button[aria-label*='option' i]",
        "button[aria-label*='action' i]",
        "button[aria-label*='source' i]",
        "[role='button'][aria-haspopup='menu']",
        "[data-testid*='menu' i]",
        "[data-testid*='more' i]",
      ];

      let menuOpened = false;
      for (const selector of menuSelectors) {
        const button = row.locator(selector).first();
        if (await this.clickLocatorIfVisible(button, 1200)) {
          menuOpened = true;
          break;
        }
      }

      if (!menuOpened) {
        const roleButtons = [
          /more/i,
          /options/i,
          /actions/i,
          /menu/i,
          /mehr/i,
          /optionen/i,
          /aktionen/i,
        ];
        for (const namePattern of roleButtons) {
          const button = row.getByRole("button", { name: namePattern }).first();
          if (await this.clickLocatorIfVisible(button, 1200)) {
            menuOpened = true;
            break;
          }
        }
      }

      if (!menuOpened) {
        continue;
      }

      const removeClicked = await this.clickRemoveFromOpenMenu();
      if (!removeClicked) {
        continue;
      }

      await randomDelay(250, 500);
      await this.clickConfirmRemovalIfPresent();
      await randomDelay(300, 600);

      return true;
    }

    return false;
  }

  private async clickRemoveFromOpenMenu(): Promise<boolean> {
    if (!this.page) {
      return false;
    }

    const page = this.page;
    const removePatterns = [
      /remove source/i,
      /delete source/i,
      /remove/i,
      /delete/i,
      /entfernen/i,
      /löschen/i,
    ];

    for (const pattern of removePatterns) {
      const menuItem = page.getByRole("menuitem", { name: pattern }).first();
      if (await this.clickLocatorIfVisible(menuItem, 1800)) {
        return true;
      }
    }

    for (const pattern of removePatterns) {
      const button = page.getByRole("button", { name: pattern }).first();
      if (await this.clickLocatorIfVisible(button, 1800)) {
        return true;
      }
    }

    const removeSelectors = [
      "[role='menuitem']:has-text('Remove source')",
      "[role='menuitem']:has-text('Delete source')",
      "[role='menuitem']:has-text('Remove')",
      "[role='menuitem']:has-text('Delete')",
      "[role='menuitem']:has-text('Entfernen')",
      "[role='menuitem']:has-text('Löschen')",
    ];

    for (const selector of removeSelectors) {
      const target = page.locator(selector).first();
      if (await this.clickLocatorIfVisible(target, 1800)) {
        return true;
      }
    }

    return false;
  }

  private async clickConfirmRemovalIfPresent(): Promise<void> {
    if (!this.page) {
      return;
    }

    const page = this.page;
    const confirmPatterns = [
      /remove/i,
      /delete/i,
      /confirm/i,
      /yes/i,
      /entfernen/i,
      /löschen/i,
      /bestätigen/i,
      /ja/i,
    ];

    for (const pattern of confirmPatterns) {
      const confirm = page.getByRole("button", { name: pattern }).first();
      if (await this.clickLocatorIfVisible(confirm, 1200)) {
        return;
      }
    }
  }

  private async triggerSourceUpload(bundlePath: string): Promise<boolean> {
    if (!this.page) {
      return false;
    }

    const page = this.page;

    // First try direct file input (fast path if input already exists).
    if (await this.setFilesOnVisibleInput(bundlePath)) {
      return true;
    }

    const addSourceOpened = await this.openAddSourceEntryPoint();
    if (!addSourceOpened) {
      return false;
    }

    const fileChooserPromise = page
      .waitForEvent("filechooser", { timeout: 5000 })
      .catch(() => null);

    const uploadOptionClicked = await this.openUploadFromComputerOption();
    if (uploadOptionClicked) {
      const chooser = await fileChooserPromise;
      if (chooser) {
        await chooser.setFiles(bundlePath);
        log.success(`  ✅ File selected via file chooser`);
        return true;
      }
    }

    // Fallback after opening add-source menu/dialog.
    if (await this.setFilesOnVisibleInput(bundlePath)) {
      return true;
    }

    return false;
  }

  private async openAddSourceEntryPoint(): Promise<boolean> {
    if (!this.page) {
      return false;
    }

    const page = this.page;
    const addSourceSelectors = [
      "button:has-text('Add source')",
      "button:has-text('Add Source')",
      "button:has-text('Quelle hinzufügen')",
      "button[aria-label*='add source' i]",
      "[data-testid*='add-source' i]",
      "[data-testid*='add_source' i]",
    ];

    for (const selector of addSourceSelectors) {
      const target = page.locator(selector).first();
      if (await this.clickLocatorIfVisible(target, 1800)) {
        return true;
      }
    }

    const addSourcePatterns = [
      /add source/i,
      /add/i,
      /quelle hinzufügen/i,
      /quelle/i,
      /hinzufügen/i,
    ];

    for (const pattern of addSourcePatterns) {
      const button = page.getByRole("button", { name: pattern }).first();
      if (await this.clickLocatorIfVisible(button, 1800)) {
        return true;
      }
    }

    return false;
  }

  private async openUploadFromComputerOption(): Promise<boolean> {
    if (!this.page) {
      return false;
    }

    const page = this.page;
    const uploadPatterns = [
      /upload/i,
      /from computer/i,
      /computer/i,
      /local file/i,
      /datei/i,
      /hochladen/i,
    ];

    for (const pattern of uploadPatterns) {
      const menuItem = page.getByRole("menuitem", { name: pattern }).first();
      if (await this.clickLocatorIfVisible(menuItem, 1800)) {
        return true;
      }
    }

    for (const pattern of uploadPatterns) {
      const button = page.getByRole("button", { name: pattern }).first();
      if (await this.clickLocatorIfVisible(button, 1800)) {
        return true;
      }
    }

    const uploadSelectors = [
      "button:has-text('Upload')",
      "button:has-text('From computer')",
      "button:has-text('Datei hochladen')",
      "button:has-text('Computer')",
      "[role='menuitem']:has-text('Upload')",
      "[role='menuitem']:has-text('From computer')",
      "[role='menuitem']:has-text('Datei')",
    ];

    for (const selector of uploadSelectors) {
      const target = page.locator(selector).first();
      if (await this.clickLocatorIfVisible(target, 1800)) {
        return true;
      }
    }

    return false;
  }

  private async setFilesOnVisibleInput(bundlePath: string): Promise<boolean> {
    if (!this.page) {
      return false;
    }

    const page = this.page;
    const inputSelectors = [
      "input[type='file']",
      "input[accept*='pdf' i]",
      "input[accept*='text' i]",
      "input[accept*='markdown' i]",
    ];

    for (const selector of inputSelectors) {
      const input = page.locator(selector).first();
      const inputExists = (await input.count().catch(() => 0)) > 0;
      if (!inputExists) {
        continue;
      }
      try {
        await input.setInputFiles(bundlePath, { timeout: 4000 });
        log.success(`  ✅ File selected via input ${selector}`);
        return true;
      } catch {
        continue;
      }
    }

    return false;
  }

  private async waitForSourceByName(sourceName: string, timeoutMs: number): Promise<boolean> {
    if (!this.page) {
      return false;
    }

    const page = this.page;
    const sourceRegex = new RegExp(this.escapeRegExp(sourceName), "i");
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const labels = page.getByText(sourceRegex);
      const labelCount = Math.min(await labels.count(), 10);
      for (let index = 0; index < labelCount; index++) {
        const label = labels.nth(index);
        const visible = await label.isVisible().catch(() => false);
        if (visible) {
          return true;
        }
      }
      await page.waitForTimeout(1000);
    }

    return false;
  }

  private async clickLocatorIfVisible(locator: Locator, timeoutMs: number): Promise<boolean> {
    try {
      const target = locator.first();
      const visible = await target.isVisible().catch(() => false);
      if (!visible) {
        return false;
      }
      await target.click({ timeout: timeoutMs });
      return true;
    } catch {
      return false;
    }
  }

  private escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  /**
   * Find the chat input element
   *
   * IMPORTANT: Matches Python implementation EXACTLY!
   * - Uses SPECIFIC selectors from Python
   * - Checks ONLY visibility (NOT disabled state!)
   *
   * Based on Python ask() method from browser_session.py:166-171
   */
  private async findChatInput(): Promise<string | null> {
    if (!this.page) {
      return null;
    }

    // Use EXACT Python selectors (in order of preference)
    const selectors = [
      "textarea.query-box-input", // ← PRIMARY Python selector
      'textarea[aria-label="Feld für Anfragen"]', // ← Python fallback
    ];

    for (const selector of selectors) {
      try {
        const element = await this.page.$(selector);
        if (element) {
          const isVisible = await element.isVisible();
          if (isVisible) {
            // NO disabled check! Just like Python!
            log.success(`  ✅ Found chat input: ${selector}`);
            return selector;
          }
        }
      } catch {
        continue;
      }
    }

    log.error(`  ❌ Could not find visible chat input`);
    return null;
  }

  /**
   * Detect if a rate limit error occurred
   *
   * Searches the page for error messages indicating rate limit/quota exhaustion.
   * Free NotebookLM accounts have 50 queries/day limit.
   *
   * @returns true if rate limit error detected, false otherwise
   */
  private async detectRateLimitError(): Promise<boolean> {
    if (!this.page) {
      return false;
    }

    // Error message selectors (common patterns for error containers)
    const errorSelectors = [
      ".error-message",
      ".error-container",
      "[role='alert']",
      ".rate-limit-message",
      "[data-error]",
      ".notification-error",
      ".alert-error",
      ".toast-error",
    ];

    // Keywords that indicate rate limiting
    const keywords = [
      "rate limit",
      "limit exceeded",
      "quota exhausted",
      "daily limit",
      "limit reached",
      "too many requests",
      "ratenlimit",
      "quota",
      "query limit",
      "request limit",
    ];

    // Check error containers for rate limit messages
    for (const selector of errorSelectors) {
      try {
        const elements = await this.page.$$(selector);
        for (const el of elements) {
          try {
            const text = await el.innerText();
            const lower = text.toLowerCase();

            if (keywords.some((k) => lower.includes(k))) {
              log.error(`🚫 Rate limit detected: ${text.slice(0, 100)}`);
              return true;
            }
          } catch {
            continue;
          }
        }
      } catch {
        continue;
      }
    }

    // Also check if chat input is disabled (sometimes NotebookLM disables input when rate limited)
    try {
      const inputSelector = "textarea.query-box-input";
      const input = await this.page.$(inputSelector);
      if (input) {
        const isDisabled = await input.evaluate((el: any) => {
          return el.disabled || el.hasAttribute("disabled");
        });

        if (isDisabled) {
          // Check if there's an error message near the input
          const parent = await input.evaluateHandle((el) => el.parentElement);
          const parentEl = parent.asElement();
          if (parentEl) {
            try {
              const parentText = await parentEl.innerText();
              const lower = parentText.toLowerCase();
              if (keywords.some((k) => lower.includes(k))) {
                log.error(`🚫 Rate limit detected: Chat input disabled with error message`);
                return true;
              }
            } catch {
              // Ignore
            }
          }
        }
      }
    } catch {
      // Ignore errors checking input state
    }

    return false;
  }

  /**
   * Reset the chat history (start a new conversation)
   */
  async reset(): Promise<void> {
    const resetOnce = async (): Promise<void> => {
      if (!this.initialized || !this.page || this.isPageClosedSafe()) {
        await this.init();
      }
      log.info(`🔄 [${this.sessionId}] Resetting chat history...`);
      // Reload the page to clear chat history
      await (this.page as Page).reload({ waitUntil: "domcontentloaded" });
      await randomDelay(2000, 3000);

      // Wait for interface to be ready again
      await this.waitForNotebookLMReady();

      // Reset message count
      this.messageCount = 0;
      this.updateActivity();

      log.success(`✅ [${this.sessionId}] Chat history reset`);
    };

    try {
      await resetOnce();
    } catch (error: any) {
      const msg = String(error?.message || error);
      if (/has been closed|Target .* closed|Browser has been closed|Context .* closed/i.test(msg)) {
        log.warning(`  ♻️  Detected closed page/context during reset. Recovering and retrying...`);
        this.initialized = false;
        if (this.page) { try { await this.page.close(); } catch {} }
        this.page = null;
        await this.init();
        await resetOnce();
        return;
      }
      log.error(`❌ [${this.sessionId}] Failed to reset: ${msg}`);
      throw error;
    }
  }

  /**
   * Close the session
   */
  async close(): Promise<void> {
    log.info(`🛑 Closing session ${this.sessionId}...`);

    if (this.page) {
      try {
        await this.page.close();
        this.page = null;
        log.success(`  ✅ Page closed`);
      } catch (error) {
        log.warning(`  ⚠️  Error closing page: ${error}`);
      }
    }

    this.initialized = false;
    log.success(`✅ Session ${this.sessionId} closed`);
  }

  /**
   * Update last activity timestamp
   */
  updateActivity(): void {
    this.lastActivity = Date.now();
  }

  /**
   * Check if session has expired (inactive for too long)
   */
  isExpired(timeoutSeconds: number): boolean {
    const inactiveSeconds = (Date.now() - this.lastActivity) / 1000;
    return inactiveSeconds > timeoutSeconds;
  }

  /**
   * Get session information
   */
  getInfo(): SessionInfo {
    const now = Date.now();
    return {
      id: this.sessionId,
      created_at: this.createdAt,
      last_activity: this.lastActivity,
      age_seconds: (now - this.createdAt) / 1000,
      inactive_seconds: (now - this.lastActivity) / 1000,
      message_count: this.messageCount,
      notebook_url: this.notebookUrl,
    };
  }

  /**
   * Get the underlying page (for advanced operations)
   */
  getPage(): Page | null {
    return this.page;
  }

  /**
   * Check if session is initialized
   */
  isInitialized(): boolean {
    return this.initialized && this.page !== null;
  }
}
