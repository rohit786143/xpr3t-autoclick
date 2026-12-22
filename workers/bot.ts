import path from "path";
import fs from "fs";
import { chromium, BrowserContext, Browser, Page } from "playwright";
import prisma from "../lib/db";
import { decryptTargetPassword } from "../lib/crypto";

export interface DashboardStats {
  xpr3tName?: string;
  assetBalance?: string;
  mainWallet?: string;
  totalDeposit?: string;
  totalWithdraw?: string;
  totalIncome?: string;
}

export interface BotRunResult {
  userId: string;
  username: string;
  success: boolean;
  message: string;
  durationMs: number;
  executedAt: Date;
}

const activeUserLocks = new Set<string>();

export function getUserSessionDir(userId: string): string {
  const baseDir =
    process.env.USER_DATA_BASE_DIR ||
    path.join(process.cwd(), ".playwright-sessions");
  const userDir = path.resolve(baseDir, `user_${userId}`);
  if (!fs.existsSync(userDir)) {
    fs.mkdirSync(userDir, { recursive: true });
  }
  return userDir;
}

export function removeUserSessionDir(userId: string): void {
  const baseDir =
    process.env.USER_DATA_BASE_DIR ||
    path.join(process.cwd(), ".playwright-sessions");
  const userDir = path.resolve(baseDir, `user_${userId}`);
  if (fs.existsSync(userDir)) {
    fs.rmSync(userDir, { recursive: true, force: true });
  }
}

const LINUX_CHROMIUM_ARGS = [
  "--headless=new",
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--disable-gpu",
  "--disable-software-rasterizer",
  "--no-zygote",
  "--disable-blink-features=AutomationControlled",
];

const DESKTOP_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

async function createHeadlessContext(
  userDataDir?: string,
  storageStatePath?: string
): Promise<{ browser: Browser | null; context: BrowserContext }> {
  const hasState = storageStatePath && fs.existsSync(storageStatePath);

  // If an explicit storageState JSON file exists, load it into an isolated browser context
  if (hasState) {
    const browser = await chromium.launch({
      headless: true,
      args: LINUX_CHROMIUM_ARGS,
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent: DESKTOP_USER_AGENT,
      storageState: storageStatePath,
    });
    return { browser, context };
  }

  if (userDataDir) {
    try {
      const context = await chromium.launchPersistentContext(userDataDir, {
        headless: true,
        viewport: { width: 1280, height: 800 },
        userAgent: DESKTOP_USER_AGENT,
        args: LINUX_CHROMIUM_ARGS,
      });
      return { browser: null, context };
    } catch {
      // Fallback to ephemeral browser context
    }
  }

  const browser = await chromium.launch({
    headless: true,
    args: LINUX_CHROMIUM_ARGS,
  });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    userAgent: DESKTOP_USER_AGENT,
  });
  return { browser, context };
}

/**
 * Extracts Total Deposit, Total Withdraw, and Total Income from XPR3T Dashboard.html.
 */
async function extractDashboardStats(page: Page): Promise<DashboardStats> {
  try {
    // Wait briefly for AJAX counters & member name (#MemIDC_Name) to replace placeholder "..."
    await page
      .waitForFunction(
        () => {
          const nameEl = document.querySelector("#MemIDC_Name");
          const nameTxt = nameEl?.textContent?.trim() || "";
          const depEl = document.querySelector("#totalDeposit");
          const depTxt = depEl?.textContent?.trim() || "";
          return (
            nameTxt.length > 0 &&
            nameTxt !== "..." &&
            depTxt.length > 0 &&
            depTxt !== "..."
          );
        },
        { timeout: 8000 }
      )
      .catch(() => {});

    const raw = await page.evaluate(() => {
      const readVal = (selector: string) => {
        const txt = document.querySelector(selector)?.textContent?.trim() || "";
        return txt && txt !== "..." ? txt : undefined;
      };
      return {
        xpr3tName: readVal("#MemIDC_Name"),
        assetBalance: readVal("#DWalletBalance"),
        mainWallet: readVal("#BWalletBalance"),
        totalDeposit: readVal("#totalDeposit"),
        totalWithdraw: readVal("#totalWithdraw"),
        totalIncome: readVal("#TotalIncome2"),
      };
    });

    return raw;
  } catch {
    return {};
  }
}

/**
 * Verifies XPR3T credentials live against https://xpr3t.com/Sign-in.html
 * and returns dashboard financial summary if login succeeds.
 */
export async function verifyXpr3tLogin(
  xpr3tUsername: string,
  plainPassword: string
): Promise<{ valid: boolean; error?: string; stats?: DashboardStats }> {
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;

  try {
    const launched = await createHeadlessContext();
    browser = launched.browser;
    context = launched.context;

    const page =
      context.pages().length > 0 ? context.pages()[0] : await context.newPage();

    await page.goto("https://xpr3t.com/Sign-in.html", {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });

    await page.locator("#inputEmail").first().fill(xpr3tUsername);
    await page.locator("#inputPassword").first().fill(plainPassword);

    const rememberCheckbox = page.locator("input[name='remember']").first();
    if (await rememberCheckbox.isVisible({ timeout: 1000 }).catch(() => false)) {
      await rememberCheckbox.check().catch(() => {});
    }

    await page.locator("#submit-login").first().click();

    await Promise.race([
      page.waitForURL((url) => !url.href.includes("Sign-in.html"), { timeout: 15000 }),
      page
        .locator(".sweet-alert.showSweetAlert, .sweet-alert.visible")
        .waitFor({ state: "visible", timeout: 8000 }),
    ]).catch(() => {});

    await page.waitForTimeout(1500);

    const swalAlert = page
      .locator(".sweet-alert.showSweetAlert p, .sweet-alert.visible p")
      .first();
    if (await swalAlert.isVisible({ timeout: 1000 }).catch(() => false)) {
      const errorText = (await swalAlert.textContent())?.trim() || "";
      if (
        page.url().includes("Sign-in.html") ||
        errorText.toLowerCase().includes("invalid") ||
        errorText.toLowerCase().includes("sorry") ||
        errorText.toLowerCase().includes("not match") ||
        errorText.toLowerCase().includes("incorrect")
      ) {
        return {
          valid: false,
          error: "Wrong username or password",
        };
      }
    }

    if (page.url().includes("Sign-in.html")) {
      return {
        valid: false,
        error: "Wrong username or password",
      };
    }

    if (!page.url().includes("Dashboard.html")) {
      await page
        .goto("https://xpr3t.com/Jmd810vPa67mEL/Dashboard.html", {
          waitUntil: "domcontentloaded",
          timeout: 20000,
        })
        .catch(() => {});
    }

    const stats = await extractDashboardStats(page);
    return { valid: true, stats };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Failed to verify XPR3T login.";
    return { valid: false, error: msg };
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

/**
 * Runs the daily automated routine for an XPR3T account on Linux VPS:
 * Uses robust headless=true with explicit Chromium flags for headless servers.
 */
export async function runBotForUser(userId: string): Promise<BotRunResult> {
  const startTime = Date.now();
  const user = await prisma.user.findUnique({ where: { id: userId } });

  if (!user) {
    throw new Error(`User with ID "${userId}" not found.`);
  }

  const accountIdentifier = user.xpr3tUsername || user.email;

  if (!user.xpr3tUsername || !user.encryptedPassword) {
    return {
      userId,
      username: accountIdentifier,
      success: false,
      message: "No XPR3T account linked yet. Please add your XPR3T Login ID & Password.",
      durationMs: Date.now() - startTime,
      executedAt: new Date(),
    };
  }

  if (activeUserLocks.has(userId)) {
    return {
      userId,
      username: accountIdentifier,
      success: false,
      message: "A bot session is already running for this user.",
      durationMs: Date.now() - startTime,
      executedAt: new Date(),
    };
  }

  activeUserLocks.add(userId);
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;

  await prisma.user.update({
    where: { id: userId },
    data: {
      lastRunStatus: "running",
      lastRunMessage: "Opening browser & checking XPR3T Dashboard...",
    },
  });

  try {
    const userDataDir = getUserSessionDir(user.id);
    const authStatePath = path.join(userDataDir, "auth.json");
    const launched = await createHeadlessContext(userDataDir, authStatePath);
    browser = launched.browser;
    context = launched.context;

    const page =
      context.pages().length > 0 ? context.pages()[0] : await context.newPage();

    console.log(`[Bot][${accountIdentifier}] Navigating to Dashboard / Sign-in...`);
    await page.goto("https://xpr3t.com/Jmd810vPa67mEL/Dashboard.html", {
      waitUntil: "load",
      timeout: 30000,
    });

    await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(1500);

    // If redirected to Sign-in.html or login form is present, perform automated login
    const isLoginPage =
      page.url().includes("Sign-in.html") ||
      (await page.locator("#inputEmail").isVisible({ timeout: 2000 }).catch(() => false));

    if (isLoginPage) {
      console.log(`[Bot][${accountIdentifier}] Login required. Checking for CAPTCHA...`);
      await page.waitForLoadState("load", { timeout: 15000 }).catch(() => {});
      await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});

      const captchaVisible = await page
        .locator(
          "#captcha_input, #captchaImg, input[placeholder*='captcha' i], input[name*='captcha' i], #captcha, .captcha, .g-recaptcha, .cf-turnstile"
        )
        .first()
        .isVisible({ timeout: 1500 })
        .catch(() => false);

      if (captchaVisible) {
        throw new Error(
          "Session expired — manual CAPTCHA login required"
        );
      }

      const plainPassword = decryptTargetPassword(user.encryptedPassword);
      if (!plainPassword) {
        throw new Error("Target site password could not be decrypted.");
      }

      const usernameInput = page.locator("#inputEmail").first();
      const passwordInput = page.locator("#inputPassword").first();
      const submitButton = page.locator("#submit-login").first();

      await usernameInput.waitFor({ state: "visible", timeout: 10000 });
      await usernameInput.fill("");
      await usernameInput.fill(user.xpr3tUsername);
      await passwordInput.fill("");
      await passwordInput.fill(plainPassword);

      const rememberCheckbox = page.locator("input[name='remember']").first();
      if (await rememberCheckbox.isVisible({ timeout: 1000 }).catch(() => false)) {
        await rememberCheckbox.check().catch(() => {});
      }

      await submitButton.click();

      // Wait for login redirection or SweetAlert popup
      await Promise.race([
        page.waitForURL((url) => !url.href.includes("Sign-in.html"), { timeout: 18000 }),
        page.locator(".sweet-alert.showSweetAlert, .sweet-alert.visible").waitFor({ state: "visible", timeout: 10000 }),
      ]).catch(() => {});

      await page.waitForTimeout(2000);

      // Check for incorrect credentials alert
      const swalAlert = page.locator(".sweet-alert.showSweetAlert p, .sweet-alert.visible p").first();
      if (await swalAlert.isVisible({ timeout: 1000 }).catch(() => false)) {
        const errorText = (await swalAlert.textContent())?.trim() || "";
        if (
          page.url().includes("Sign-in.html") ||
          errorText.toLowerCase().includes("invalid") ||
          errorText.toLowerCase().includes("sorry") ||
          errorText.toLowerCase().includes("not match") ||
          errorText.toLowerCase().includes("incorrect")
        ) {
          throw new Error(`Wrong username or password (${errorText || "Invalid credentials"})`);
        }
      }

      // If still on Sign-in.html without SweetAlert error, retry submit once in case JS wasn't ready
      if (page.url().includes("Sign-in.html")) {
        await submitButton.click().catch(() => {});
        await page.waitForURL((url) => !url.href.includes("Sign-in.html"), { timeout: 12000 }).catch(() => {});
        await page.waitForTimeout(1500);

        if (await swalAlert.isVisible({ timeout: 1000 }).catch(() => false)) {
          const retryError = (await swalAlert.textContent())?.trim() || "";
          throw new Error(`Wrong username or password (${retryError || "Invalid credentials"})`);
        }

        if (page.url().includes("Sign-in.html")) {
          throw new Error("xpr3t.com login page did not redirect after submit. Please try Test Click again.");
        }
      }
    }

    // Dismiss any announcement / news modal on Dashboard
    const modalClose = page.locator(".cfx-modal-close, button.confirm").first();
    if (await modalClose.isVisible({ timeout: 2000 }).catch(() => false)) {
      await modalClose.click().catch(() => {});
    }

    // Wait for Arbitrage Engine check to complete on Dashboard
    console.log(`[Bot][${accountIdentifier}] Checking Arbitrage Engine button...`);
    await page.waitForTimeout(2500);

    const arbitrageBtn = page.locator("#btnArbitrageStart");
    let btnText = "";

    try {
      await arbitrageBtn.waitFor({ state: "visible", timeout: 10000 });
      btnText = (await arbitrageBtn.textContent())?.trim() || "";
    } catch {
      btnText = (await arbitrageBtn.textContent().catch(() => ""))?.trim() || "";
    }

    console.log(`[Bot][${accountIdentifier}] Current Arbitrage button text: "${btnText}"`);

    let finalMessage = "";

    if (btnText.toLowerCase().includes("start")) {
      // Need to click Start Engine!
      console.log(`[Bot][${accountIdentifier}] "Start Now" detected! Clicking Arbitrage Start Engine button...`);
      await arbitrageBtn.click();
      await page.waitForTimeout(3000);

      const durationMs = Date.now() - startTime;
      finalMessage = `Clicked Start Engine successfully! Daily trade activated. (${durationMs}ms)`;
    } else if (btnText.toLowerCase().includes("view trade")) {
      // Already active
      console.log(`[Bot][${accountIdentifier}] "View Trade" detected! Already started for today.`);
      const durationMs = Date.now() - startTime;
      finalMessage = `Engine already active for today (View Trade). (${durationMs}ms)`;
    } else {
      const card = page.locator("#arbitrageEngineCard");
      if (await card.isVisible({ timeout: 2000 }).catch(() => false)) {
        await card.click().catch(() => {});
      }
      const durationMs = Date.now() - startTime;
      finalMessage = `Dashboard loaded: Engine status "${btnText || 'Active'}" (${durationMs}ms)`;
    }

    const stats = await extractDashboardStats(page);

    // Save fresh storageState (auth.json) so future runs can open Dashboard directly
    await context.storageState({ path: authStatePath }).catch(() => {});

    const durationMs = Date.now() - startTime;
    const executedAt = new Date();

    await prisma.$transaction([
      prisma.user.update({
        where: { id: user.id },
        data: {
          lastRunAt: executedAt,
          lastRunStatus: "success",
          lastRunMessage: finalMessage,
          ...(stats.xpr3tName ? { xpr3tName: stats.xpr3tName } : {}),
          ...(stats.assetBalance ? { assetBalance: stats.assetBalance } : {}),
          ...(stats.mainWallet ? { mainWallet: stats.mainWallet } : {}),
          ...(stats.totalDeposit ? { totalDeposit: stats.totalDeposit } : {}),
          ...(stats.totalWithdraw ? { totalWithdraw: stats.totalWithdraw } : {}),
          ...(stats.totalIncome ? { totalIncome: stats.totalIncome } : {}),
          ...(stats.totalDeposit || stats.totalWithdraw || stats.totalIncome
            ? { statsUpdatedAt: executedAt }
            : {}),
        },
      }),
      prisma.runLog.create({
        data: {
          userId: user.id,
          status: "success",
          message: finalMessage,
          durationMs,
          executedAt,
        },
      }),
    ]);

    console.log(`[Bot][${accountIdentifier}] SUCCESS: ${finalMessage}`);

    return {
      userId: user.id,
      username: accountIdentifier,
      success: true,
      message: finalMessage,
      durationMs,
      executedAt,
    };
  } catch (error: unknown) {
    const durationMs = Date.now() - startTime;
    const executedAt = new Date();
    const rawErrorMessage =
      error instanceof Error ? error.message : "Unknown Playwright error";

    let displayError = rawErrorMessage;
    if (rawErrorMessage.startsWith("Wrong username or password")) {
      displayError = "Wrong username or password";
    }

    console.error(`[Bot][${accountIdentifier}] FAILED: ${displayError}`);

    await prisma.$transaction([
      prisma.user.update({
        where: { id: user.id },
        data: {
          lastRunAt: executedAt,
          lastRunStatus: "failed",
          lastRunMessage: displayError,
        },
      }),
      prisma.runLog.create({
        data: {
          userId: user.id,
          status: "failed",
          message: displayError,
          durationMs,
          executedAt,
        },
      }),
    ]);

    return {
      userId: user.id,
      username: accountIdentifier,
      success: false,
      message: displayError,
      durationMs,
      executedAt,
    };
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    if (browser) {
      await browser.close().catch(() => {});
    }
    activeUserLocks.delete(userId);
  }
}

export async function runAllActiveUsers(): Promise<BotRunResult[]> {
  const now = new Date();
  // Expire any active non-admin subscriptions that have passed their validity date
  await prisma.user.updateMany({
    where: {
      role: { not: "admin" },
      status: "active",
      subscriptionExpiresAt: { lt: now },
    },
    data: {
      status: "inactive",
      lastRunMessage: "Subscription expired. Please renew your plan to continue Auto-Click.",
    },
  });

  const activeUsers = await prisma.user.findMany({
    where: {
      status: "active",
      xpr3tUsername: { not: null },
    },
    orderBy: { createdAt: "asc" },
  });

  console.log(`[Worker] Running daily Arbitrage Engine bot for ${activeUsers.length} user(s)...`);

  const results: BotRunResult[] = [];
  for (const user of activeUsers) {
    try {
      const result = await runBotForUser(user.id);
      results.push(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Unknown error";
      console.error(`[Worker][${user.xpr3tUsername || user.email}] Error (continuing loop): ${msg}`);
      results.push({
        userId: user.id,
        username: user.xpr3tUsername || user.email,
        success: false,
        message: msg,
        durationMs: 0,
        executedAt: new Date(),
      });
    }
  }
  return results;
}

export interface MultiAccountConfigEntry {
  id: string;
  name: string;
  storageState: string;
}

export interface MultiAccountResult {
  id: string;
  name: string;
  status: "success" | "expired" | "failed";
  message: string;
}

/**
 * Runs a sequential loop over accounts listed in accounts.config.json (e.g. auth-acc1.json ... auth-acc6.json).
 * If one account's session has expired and redirects to Sign-in.html, only that account is marked
 * "Session expired — manual CAPTCHA login required" while remaining accounts continue cleanly.
 */
export async function runMultiAccountConfig(
  configPath = path.resolve(process.cwd(), "accounts.config.json")
): Promise<MultiAccountResult[]> {
  if (!fs.existsSync(configPath)) {
    throw new Error(`Config file not found: ${configPath}`);
  }

  const accounts: MultiAccountConfigEntry[] = JSON.parse(
    fs.readFileSync(configPath, "utf-8")
  );
  const results: MultiAccountResult[] = [];

  for (const acc of accounts) {
    const statePath = path.resolve(process.cwd(), acc.storageState);
    if (!fs.existsSync(statePath)) {
      const msg = `Session file missing (${acc.storageState}) — manual CAPTCHA login required`;
      console.warn(`[MultiBot][${acc.name}] ${msg}`);
      results.push({ id: acc.id, name: acc.name, status: "expired", message: msg });
      continue;
    }

    let browser: Browser | null = null;
    let context: BrowserContext | null = null;
    try {
      const launched = await createHeadlessContext(undefined, statePath);
      browser = launched.browser;
      context = launched.context;

      const page =
        context.pages().length > 0 ? context.pages()[0] : await context.newPage();

      await page.goto("https://xpr3t.com/Jmd810vPa67mEL/Dashboard.html", {
        waitUntil: "load",
        timeout: 30000,
      });
      await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
      await page.waitForTimeout(1500);

      if (page.url().includes("Sign-in.html")) {
        const msg = "Session expired — manual CAPTCHA login required";
        console.warn(`[MultiBot][${acc.name}] ${msg}`);
        results.push({ id: acc.id, name: acc.name, status: "expired", message: msg });
        continue;
      }

      const modalClose = page.locator(".cfx-modal-close, button.confirm").first();
      if (await modalClose.isVisible({ timeout: 2000 }).catch(() => false)) {
        await modalClose.click().catch(() => {});
      }

      const arbitrageBtn = page.locator("#btnArbitrageStart");
      await arbitrageBtn.waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
      const btnText = (await arbitrageBtn.textContent().catch(() => ""))?.trim() || "";

      let msg = "";
      if (btnText.toLowerCase().includes("start")) {
        await arbitrageBtn.click();
        await page.waitForTimeout(3000);
        msg = "Clicked Start Engine successfully!";
      } else if (btnText.toLowerCase().includes("view trade")) {
        msg = "Engine already active for today (View Trade).";
      } else {
        msg = `Dashboard loaded (button: "${btnText || "Active"}")`;
      }

      await context.storageState({ path: statePath }).catch(() => {});
      console.log(`[MultiBot][${acc.name}] SUCCESS: ${msg}`);
      results.push({ id: acc.id, name: acc.name, status: "success", message: msg });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Unknown error";
      console.error(`[MultiBot][${acc.name}] FAILED: ${msg}`);
      results.push({ id: acc.id, name: acc.name, status: "failed", message: msg });
    } finally {
      if (context) await context.close().catch(() => {});
      if (browser) await browser.close().catch(() => {});
    }
  }

  console.table(results);
  return results;
}

function getMsUntilNextMidnightIST(): number {
  const now = new Date();
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const nowIst = new Date(now.getTime() + istOffsetMs);

  const nextRunIst = new Date(nowIst);
  nextRunIst.setUTCDate(nextRunIst.getUTCDate() + 1);
  nextRunIst.setUTCHours(0, 1, 0, 0);

  const msUntilRun = nextRunIst.getTime() - nowIst.getTime();
  return Math.max(msUntilRun, 1000);
}

export async function startDailyMidnightScheduler(): Promise<void> {
  console.log("[Scheduler] Initializing 12:00 AM Midnight IST Daily Auto-Click Scheduler...");

  async function scheduleNext() {
    const msUntilMidnight = getMsUntilNextMidnightIST();
    const hours = (msUntilMidnight / (1000 * 60 * 60)).toFixed(2);
    console.log(
      `[Scheduler] Next daily click run scheduled at 12:01 AM IST (in ${hours} hours / ${Math.round(msUntilMidnight / 1000)} seconds).`
    );

    setTimeout(async () => {
      try {
        console.log(`[Scheduler] 12:01 AM IST Triggered! Running all active accounts...`);
        await runAllActiveUsers();
      } catch (err) {
        console.error("[Scheduler] Error during midnight run:", err);
      } finally {
        scheduleNext();
      }
    }, msUntilMidnight);
  }

  scheduleNext();
}

const isMainModule =
  typeof require !== "undefined" && require.main === module
    ? true
    : process.argv[1]?.replace(/\\/g, "/").endsWith("workers/bot.ts");

if (isMainModule) {
  const runMulti = process.argv.includes("--multi");
  const runOnce = process.argv.includes("--once");

  if (runMulti) {
    runMultiAccountConfig()
      .then(() => {
        console.log("[MultiBot] Sequential multi-account execution complete.");
        process.exit(0);
      })
      .catch((err) => {
        console.error("[MultiBot] Fatal error:", err);
        process.exit(1);
      });
  } else if (runOnce) {
    runAllActiveUsers()
      .then(() => {
        console.log("[Worker] Single execution complete.");
        process.exit(0);
      })
      .catch((err) => {
        console.error("[Worker] Fatal error:", err);
        process.exit(1);
      });
  } else {
    runAllActiveUsers().finally(() => {
      startDailyMidnightScheduler().catch((err) => {
        console.error("[Worker] Fatal error starting scheduler:", err);
        process.exit(1);
      });
    });
  }
}
