import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import worker from "../main.js";

const endpoint = "https://worker.example/api/circles";
const sentinel = "private-read-key-sentinel";
const env = { DISCOURSE_READ_KEY: sentinel, API_KEY: "newsletter-key-sentinel" };
const htmlAim = '<img src="missing" onerror="alert(1)"> Circle aim';

function group(name, parent, fields = {}) {
  return {
    name,
    full_name: name,
    visibility_level: 0,
    bio_raw: (parent ? "Parent Circle: @" + parent + "\n\n" : "") +
      "## Aim\n\n" + htmlAim + "\n\n## Members\nPrivate roster",
    incoming_email: "hidden@forum.valleyhousing.coop| invalid?cc=external@valleyhousing.coop | first@valleyhousing.coop | second@valleyhousing.coop",
    ...fields,
  };
}

let groups;
let cache;
let pending;
let ctx;
const originalCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");

beforeEach(() => {
  groups = [
    group("mission-circle", null),
    group("general-circle", "mission-circle"),
    group("dev", "general-circle", { full_name: "Development Circle" }),
    group("sfl-dev", "dev", { incoming_email: "internal@forum.valleyhousing.coop" }),
    group("17-adams-st-circle", "dev", { bio_raw: "Parent Circle: @dev\n\n## Aim\n\nResident control.\n\n## Domain\nOther text" }),
    ...Array.from({ length: 12 }, (_, index) => group("ignored-" + index, "general-circle")),
  ];
  cache = new Map();
  pending = [];
  ctx = { waitUntil: (promise) => pending.push(promise) };
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        async match(key) { return cache.get(key.url)?.clone(); },
        async put(key, response) { cache.set(key.url, response); },
      },
    },
  });
  mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin + url.pathname, "https://forum.valleyhousing.coop/groups.json");
    assert.deepEqual(options.headers, {
      Accept: "application/json", "Api-Key": sentinel, "Api-Username": "system",
    });
    assert.equal(options.redirect, "manual");
    assert.equal(options.cache, "no-store");
    const page = Number(url.searchParams.get("page"));
    return Response.json({ groups: groups.slice(page * 15, (page + 1) * 15), total_rows_groups: groups.length });
  });
});

afterEach(() => {
  mock.restoreAll();
  if (originalCaches) Object.defineProperty(globalThis, "caches", originalCaches);
  else delete globalThis.caches;
});

test("projects a paginated directory, selects one apex alias, and caches only public fields", async () => {
  const response = await worker.fetch(new Request(endpoint + "?first"), env, ctx);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=900");
  const directory = await response.json();
  assert.deepEqual(directory.map(({ id }) => id), [
    "mission-circle", "general-circle", "dev", "sfl-dev", "17-adams-st-circle",
  ]);
  assert.deepEqual(directory[2], {
    id: "dev", name: "Development Circle", parent: "general-circle", aim: htmlAim,
    email: "first@valleyhousing.coop",
  });
  assert.equal(directory[3].email, null);
  assert.equal(directory[4].parent, "dev");
  assert.equal(directory[4].aim, "Resident control.");
  assert.equal(fetch.mock.callCount(), 2);
  await Promise.all(pending);
  assert.deepEqual(await cache.get(endpoint).clone().json(), directory);

  groups[2].visibility_level = 2;
  const cached = await worker.fetch(new Request(endpoint + "?second"), env, ctx);
  assert.deepEqual(await cached.json(), directory);
  assert.equal(fetch.mock.callCount(), 2);

  // Simulate cache expiry before the next refresh.
  cache.delete(endpoint);
  const refreshed = await worker.fetch(new Request(endpoint), env, ctx);
  assert.deepEqual((await refreshed.json()).map(({ id }) => id), ["mission-circle", "general-circle"]);
});

test("omits non-public, ambiguous, disconnected, cyclic, and excessively deep branches", async () => {
  groups = [
    group("mission-circle", null),
    group("general-circle", "mission-circle"),
    group("membership-circle", "general-circle"),
    group("housing-infra", "membership-circle"),
    group("land-stewardship", "housing-infra"),
    group("finance-circle", "land-stewardship"),
    group("dev", "sfl-dev"),
    group("sfl-dev", "dev"),
    group("17-adams-st-circle", null, { bio_raw: "Aim: **Resident control.**" }),
  ];
  const response = await worker.fetch(new Request(endpoint), env, ctx);
  assert.deepEqual((await response.json()).map(({ id }) => id), [
    "mission-circle", "general-circle", "membership-circle", "housing-infra", "land-stewardship",
  ]);
  cache.clear();
  groups[1].visibility_level = "0";
  delete groups[2].visibility_level;
  groups[3].bio_raw = "Parent Circle: @mission-circle\nParent Circle: @general-circle";
  const refreshed = await worker.fetch(new Request(endpoint), env, ctx);
  assert.deepEqual((await refreshed.json()).map(({ id }) => id), ["mission-circle"]);
});

for (const [label, upstream] of [
  ["redirect", () => Response.redirect("https://elsewhere.example/", 302)],
  ["auth error", () => new Response(sentinel, { status: 401 })],
  ["permission error", () => new Response(sentinel, { status: 403 })],
  ["rate limit", () => new Response(sentinel, { status: 429 })],
  ["timeout", () => { throw new Error(sentinel); }],
  ["invalid JSON", () => new Response(sentinel)],
  ["incomplete pagination", (input) => Response.json({
    groups: new URL(input).searchParams.get("page") === "0" ? groups.slice(0, 15) : groups.slice(15, 16),
    total_rows_groups: 17,
  })],
  ["changing total", (input) => {
    const first = new URL(input).searchParams.get("page") === "0";
    return Response.json({ groups: first ? groups.slice(0, 15) : groups.slice(15), total_rows_groups: first ? 17 : 18 });
  }],
  ["missing root", () => Response.json({ groups: [], total_rows_groups: 0 })],
]) {
  test(label + " returns a generic uncached 502", async () => {
    fetch.mock.mockImplementation(upstream);
    const response = await worker.fetch(new Request(endpoint), env, ctx);
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), { error: "Circles are temporarily unavailable." });
    assert.equal(cache.size, 0);
  });
}

test("an unset read key never falls back to the newsletter key", async () => {
  const response = await worker.fetch(new Request(endpoint), { API_KEY: sentinel }, ctx);
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(fetch.mock.callCount(), 0);
});
