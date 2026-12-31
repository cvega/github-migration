import { afterEach, describe, expect, test } from "bun:test";
import { fetchGitHubStatus, getCachedGitHubStatus } from "./github-status";

const realDateNow = Date.now;
const realWarn = console.warn;

afterEach(() => {
  Date.now = realDateNow;
  console.warn = realWarn;
});

describe("getCachedGitHubStatus", () => {
  test("returns an all-clear initial value without fetching", () => {
    expect(getCachedGitHubStatus()).toEqual({ ok: true, incidentCount: 0, incidents: [] });
  });

  test("fetches, maps, caches, and gracefully retains the last known status", async () => {
    let now = 1_000_000;
    let fetchCalls = 0;
    Date.now = () => now;
    console.warn = () => {};
    const fetchIncident = async () => {
      fetchCalls += 1;
      return Response.json({
        incidents: [
          { name: "Actions disruption", status: "investigating", shortlink: "https://stspg.io/x" },
        ],
      });
    };

    const incidentStatus = {
      ok: false,
      incidentCount: 1,
      incidents: [
        { name: "Actions disruption", status: "investigating", url: "https://stspg.io/x" },
      ],
    };
    expect(await fetchGitHubStatus(fetchIncident)).toEqual(incidentStatus);
    expect(await fetchGitHubStatus(fetchIncident)).toEqual(incidentStatus);
    expect(fetchCalls).toBe(1);
    expect(getCachedGitHubStatus()).toEqual(incidentStatus);

    now += 60_001;
    expect(await fetchGitHubStatus(async () => new Response(null, { status: 503 }))).toEqual(
      incidentStatus,
    );

    now += 60_001;
    expect(
      await fetchGitHubStatus(async () => {
        throw new Error("offline");
      }),
    ).toEqual(incidentStatus);
  });
});
