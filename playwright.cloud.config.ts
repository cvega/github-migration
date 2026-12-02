import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

const server = base.webServer;
if (!server || Array.isArray(server)) throw new Error("Expected the fixture application server");

export default defineConfig({
  ...base,
  testMatch: "**/*.cloud.ts",
  webServer: {
    ...server,
    env: { ...server.env, BITBUCKET_SOURCE_EDITION: "cloud", BITBUCKET_SOURCE_WORKSPACE: "acme" },
  },
  projects: base.projects?.filter((project) => project.name !== "scoped-dashboard"),
});
