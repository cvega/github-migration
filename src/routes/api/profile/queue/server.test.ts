import { expect, test } from "bun:test";
import { POST } from "./+server";

function queue(body: Record<string, unknown>) {
  return POST({
    locals: { authEnabled: false },
    request: new Request("http://local/api/profile/queue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: "enterprise", ...body }),
    }),
  } as never);
}

test("enterprise profiling rejects an unknown provider or scope", async () => {
  for (const body of [{ sourceProvider: "svn" }, { sourceProvider: "github", scope: "one" }]) {
    const response = await queue(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Choose an enterprise source." });
  }
});

test("a GitHub enterprise needs a valid slug before discovery", async () => {
  for (const enterprise of [undefined, "", "-bad", "a".repeat(101), 7]) {
    const response = await queue({ sourceProvider: "github", enterprise });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Enter the GitHub enterprise slug." });
  }
});

test("a GitLab enterprise group is optional but must be a valid group path", async () => {
  for (const enterprise of ["bad//path", " ", 7]) {
    const response = await queue({ sourceProvider: "gitlab", enterprise });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Enter a valid GitLab group path." });
  }
});
