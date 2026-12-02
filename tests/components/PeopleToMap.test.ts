import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import type { render as renderType } from "svelte/server";
import { createServer, type ViteDevServer } from "vite";
import type PeopleToMap from "../../src/lib/components/profile/PeopleToMap.svelte";

let server: ViteDevServer;
let Card: typeof PeopleToMap;
let render: typeof renderType;

beforeAll(async () => {
  server = await createServer({
    configFile: false,
    cacheDir: "node_modules/.vite-people-to-map-test",
    plugins: [svelte()],
    resolve: { alias: { $lib: fileURLToPath(new URL("../../src/lib", import.meta.url)) } },
    server: { middlewareMode: true, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { noExternal: ["svelte"] },
  });
  const module = await server.ssrLoadModule("/src/lib/components/profile/PeopleToMap.svelte");
  Card = module.default;
  ({ render } = await server.ssrLoadModule("svelte/server"));
});

afterAll(async () => {
  await server?.close();
});

describe("People to map card", () => {
  test("shows observed counts, mapping progress, and the mapping action", () => {
    const { body } = render(Card, {
      props: {
        people: { kind: "at-least", value: 25 },
        teams: { kind: "at-least", value: 3 },
        mapping: { status: "exact", mapped: 5, total: 30 },
      },
    });

    expect(body).toContain("25+ people and 3+ teams to map");
    expect(body).toContain("Found across these projects. Map them before you migrate");
    expect(body).toContain("5 of 30 people mapped");
    expect(body).toMatch(/<progress[^>]*value="5"[^>]*max="30"/);
    expect(body).toMatch(/href="\/mannequins"[^>]*>Map people/);
    expect(body).not.toContain('href="/migrate"');
  });

  test("offers both mapping review and migration when everyone is mapped", () => {
    const { body } = render(Card, {
      props: {
        people: { kind: "exact", value: 25 },
        teams: { kind: "exact", value: 3 },
        mapping: { status: "exact", mapped: 25, total: 25 },
      },
    });

    expect(body).toContain("Everyone is mapped");
    expect(body).toMatch(/href="\/mannequins"[^>]*>View mappings/);
    expect(body).toMatch(/href="\/migrate"[^>]*>Start a migration/);
  });

  test("keeps mapping open when counts or completeness are uncertain", () => {
    const { body } = render(Card, {
      props: {
        people: { kind: "unavailable", reason: "forbidden" },
        teams: { kind: "exact", value: 1 },
        mapping: { status: "at-least", mapped: 5, total: 5 },
      },
    });

    expect(body).toContain("people count unavailable · 1 team");
    expect(body).toContain("5+ people mapped");
    expect(body).not.toContain("<progress");
    expect(body).not.toContain("Everyone is mapped");
    expect(body).toMatch(/href="\/mannequins"[^>]*>Map people/);
  });
});
