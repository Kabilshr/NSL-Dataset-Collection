import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chromium, expect as pwExpect, type Browser, type Page } from "@playwright/test";
import { closeSync, openSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";


async function withBundleLock<T>(action: () => Promise<T>): Promise<T> {
  const lockPath = join(tmpdir(), "nsl-web-test-bundle.lock");
  const deadline = Date.now() + 30_000;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = openSync(lockPath, "wx");
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await Bun.sleep(10);
    }
  }
  try {
    return await action();
  } finally {
    closeSync(fd);
    try {
      unlinkSync(lockPath);
    } catch {
      /* best effort cleanup */
    }
  }
}
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let page: Page;

const fixtureSource = `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from ${JSON.stringify(join(import.meta.dir, "dialog"))};

function App() {
  const [open, setOpen] = useState(false);
  const [size, setSize] = useState<"sm" | "md" | "lg" | "xl">("lg");
  return (
    <div>
      <button id="outside">Outside</button>
      <button id="programmatic" onClick={() => setOpen(true)}>Open programmatically</button>
      <select
        aria-label="Dialog size"
        value={size}
        onChange={(event) => setSize(event.target.value as "sm" | "md" | "lg" | "xl")}
      >
        <option value="sm">sm</option>
        <option value="md">md</option>
        <option value="lg">lg</option>
        <option value="xl">xl</option>
      </select>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger>Open dialog</DialogTrigger>
        <DialogContent size={size}>
          <DialogTitle>Test dialog</DialogTitle>
          <DialogDescription>Test dialog description</DialogDescription>
          <button id="first">First action</button>
          <button id="second">Second action</button>
          <DialogClose>Close dialog</DialogClose>
        </DialogContent>
      </Dialog>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
`;

beforeAll(async () => {
  const outPath = join(
    tmpdir(),
    `nsl-web-fixture-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.js`,
  );
  const buildScript = `
import { writeFileSync } from "node:fs";
const build = await Bun.build({
  entrypoints: ["fixture"],
  plugins: [{
    name: "fixture",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^fixture$/ }, () => ({ path: "fixture", namespace: "fixture" }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
        contents: ${JSON.stringify(fixtureSource)},
        loader: "tsx",
        resolveDir: ${JSON.stringify(import.meta.dir)},
      }));
    },
  }],
  target: "browser",
  define: { "process.env.NODE_ENV": '"development"' },
});
if (!build.success) {
  console.error(build.logs.map(String).join("\\n"));
  process.exit(1);
}
writeFileSync(${JSON.stringify(outPath)}, await build.outputs[0].text());
`;
  const build = await withBundleLock(async () =>
    Bun.spawnSync([process.execPath, "-e", buildScript], {
      cwd: join(import.meta.dir, "../.."),
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  if (build.exitCode !== 0) {
    throw new Error(`Fixture build failed: ${build.stderr.toString()}`);
  }
  const script = await Bun.file(outPath).text();
  unlinkSync(outPath);
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/fixture.js") {
        return new Response(script, { headers: { "content-type": "text/javascript" } });
      }
      if (path === "/styles.css") {
        return new Response(Bun.file(join(import.meta.dir, "../../styles.css")));
      }
      if (path !== "/") return new Response(null, { status: 404 });
      return new Response(
        '<!doctype html><link rel="stylesheet" href="/styles.css"><div id="root"></div><script type="module" src="/fixture.js"></script>',
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  browser = await chromium.launch({ headless: true });
});

beforeEach(async () => {
  page = await browser.newPage();
  await page.goto(server.url.toString());
  await page.getByRole("button", { name: "Open dialog" }).waitFor();
});

afterEach(async () => {
  await page?.close();
});

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

describe("shared Dialog primitive", () => {
  test("uses modal classes, sizes and accessible title/description via the Radix portal", async () => {
    await page.getByLabel("Dialog size").selectOption("lg");
    await page.getByRole("button", { name: "Open dialog" }).click();
    const dialog = page.getByRole("dialog", { name: "Test dialog" });
    await pwExpect(dialog).toBeVisible();
    await pwExpect(dialog).toHaveAccessibleDescription("Test dialog description");
    await pwExpect(dialog).toHaveClass(/ui-modal/);
    await pwExpect(dialog).toHaveClass(/ui-modal-size-lg/);
    await pwExpect(dialog).not.toHaveClass(/ui-dialog/);
    await pwExpect(page.locator(".ui-modal-overlay")).toHaveCount(1);
    await pwExpect(page.locator(".ui-dialog-overlay")).toHaveCount(0);

    for (const size of ["sm", "md", "xl"] as const) {
      await page.getByLabel("Dialog size").selectOption(size);
      await pwExpect(dialog).toHaveClass(new RegExp(`ui-modal-size-${size}`));
    }
    await page.getByLabel("Dialog size").selectOption("md");
    await pwExpect(dialog).toHaveClass(/ui-modal-size-md/);
  });

  test("traps focus, restores focus on Escape and closes through DialogClose", async () => {
    const trigger = page.getByRole("button", { name: "Open dialog" });
    await trigger.focus();
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Test dialog" });
    await pwExpect(dialog).toBeVisible();

    // Tab/Shift+Tab stay inside the Radix modal focus scope.
    for (let index = 0; index < 8; index += 1) {
      await page.keyboard.press(index % 2 === 0 ? "Tab" : "Shift+Tab");
      const inside = await page.evaluate(() => {
        const content = document.querySelector('[role="dialog"]');
        return Boolean(content && document.activeElement && content.contains(document.activeElement));
      });
      expect(inside).toBe(true);
    }

    await page.keyboard.press("Escape");
    await pwExpect(dialog).toHaveCount(0);
    await pwExpect(trigger).toBeFocused();

    await trigger.click();
    await pwExpect(dialog).toBeVisible();
    await page.getByRole("button", { name: "Close dialog" }).click();
    await pwExpect(dialog).toHaveCount(0);
    await pwExpect(trigger).toBeFocused();

    // Dialogs opened without a DialogTrigger also restore focus to the opener.
    const programmatic = page.getByRole("button", { name: "Open programmatically" });
    await programmatic.focus();
    await programmatic.click();
    await pwExpect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await pwExpect(dialog).toHaveCount(0);
    await pwExpect(programmatic).toBeFocused();
  });
});
