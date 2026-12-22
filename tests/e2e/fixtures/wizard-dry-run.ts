import { expect, type Page } from "@playwright/test";
import { stringify } from "devalue";

export async function checkWizardDryRun(page: Page, selection: Record<string, unknown>) {
  const action = page.getByRole("button", { name: "Dry run", exact: true });
  const start = page.getByRole("button", { name: "Start migration", exact: true });
  const launches: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/migrate/batches")
      launches.push(request.url());
  });
  let denied = true;
  await page.route("**/api/migrate/batches/dry-run", route => {
    expect(route.request().postDataJSON()).toMatchObject(selection);
    return denied
      ? route.fulfill({ status: 403, json: { error: "Dry run selection unavailable" } })
      : route.fulfill({ json: { id: "wizard-result" } });
  });
  await action.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Dry run selection unavailable");
  await expect(start).toBeEnabled();
  denied = false;
  await page.route("**/wizard-result/dry-run/__data.json*", async route => {
    const response = await route.fetch();
    const payload = await response.json();
    const data = {
      id: "wizard-result", selectionKey: "fixture", source: "Bitbucket Data Center",
      targetOrg: "engineering", holdForVerification: selection.holdForVerification === true, imports: [["automation"]], repositories: [{
        sourceRepo: "INFRA/automation", targetRepo: "automation", status: "ready",
        source: "readable", targetName: "available", visibility: "allowed",
        people: { coverage: "exact", missing: 0, lookupUnavailable: false },
        teams: { coverage: "exact", missing: 0 },
      }],
    };
    payload.nodes[payload.nodes.length - 1] = { type: "data", data: JSON.parse(stringify(data)), uses: { params: ["id"] } };
    await route.fulfill({ response, status: 200, json: payload });
  });
  await action.press("Enter");
  await expect(page).toHaveURL(/\/wizard-result\/dry-run$/);
  await expect(page.getByText("1 of 1 repository is ready")).toBeVisible();
  await expect(page.getByText(selection.holdForVerification === true
    ? /destination stays locked until unlock is approved/ : /destination unlocks automatically/)).toBeVisible();
  expect(launches).toEqual([]);
}
