import { afterEach, expect, test } from "bun:test";

const original = process.env.PLAYWRIGHT_TEST;

afterEach(() => {
  if (original === undefined) delete process.env.PLAYWRIGHT_TEST;
  else process.env.PLAYWRIGHT_TEST = original;
});

async function resolveConfig(command: "serve" | "build") {
  delete process.env.PLAYWRIGHT_TEST;
  const { default: config } = await import(`./vite.config.ts?command=${command}`);
  return config({
    command,
    mode: command === "serve" ? "development" : "production",
    isPreview: false,
  });
}

test.each(["serve", "build"] as const)(
  "%s does not watch or reload dotenv files, since the app loads .env once through bun --env-file",
  async (command) => {
    expect((await resolveConfig(command)).envDir).toBe(false);
  },
);
