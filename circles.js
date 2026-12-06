const forumUrl = "https://forum.valleyhousing.coop";
const root = "mission-circle";
const publicCircles = new Set([
  root,
  "general-circle",
  "membership-circle",
  "housing-infra",
  "land-stewardship",
  "finance-circle",
  "dev",
  "sfl-dev",
  "17-adams-st-circle",
]);
const adamsStreet = "17-adams-st-circle";

export async function circles(request, env, ctx) {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Content-Type": "application/json; charset=utf-8",
  };
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { ...headers, "Access-Control-Allow-Methods": "GET, OPTIONS" },
    });
  }
  if (request.method !== "GET") {
    return new Response(null, {
      status: 405,
      headers: { ...headers, Allow: "GET, OPTIONS" },
    });
  }

  try {
    const apiKey = env.DISCOURSE_READ_KEY;
    if (!apiKey) throw new Error("Missing Discourse read key");

    const cacheKey = new Request(new URL("/api/circles", request.url));
    const cached = await caches.default.match(cacheKey);
    if (cached) return cached;

    const result = circleDirectory(await loadGroups(apiKey));
    if (result.length === 0) throw new Error("Missing public Mission Circle");

    const response = Response.json(result, {
      headers: { ...headers, "Cache-Control": "public, max-age=900" },
    });
    ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
    return response;
  } catch {
    return Response.json(
      { error: "Circles are temporarily unavailable." },
      { status: 502, headers: { ...headers, "Cache-Control": "no-store" } },
    );
  }
}

async function loadGroups(apiKey) {
  const groups = new Map();
  let expectedTotal;
  let pageSize;
  const signal = AbortSignal.timeout(10000);
  for (let page = 0; page < 10; page++) {
    const url = new URL("/groups.json", forumUrl);
    url.searchParams.set("page", String(page));
    const response = await fetch(url, {
      headers: { Accept: "application/json", "Api-Key": apiKey, "Api-Username": "system" },
      redirect: "manual",
      cache: "no-store",
      signal,
    });
    if (!response.ok) throw new Error("Could not read Discourse groups");

    const { groups: batch, total_rows_groups: total } = await response.json();
    if (
      !Array.isArray(batch) ||
      !Number.isSafeInteger(total) ||
      total < 0 ||
      (expectedTotal !== undefined && total !== expectedTotal)
    ) {
      throw new Error("Invalid group page");
    }
    expectedTotal = total;
    pageSize ??= batch.length;
    for (const group of batch) {
      if (typeof group?.name !== "string" || groups.has(group.name)) {
        throw new Error("Invalid or duplicate group");
      }
      groups.set(group.name, group);
    }
    if (groups.size === total) return groups;
    if (batch.length === 0 || batch.length < pageSize || groups.size > total) {
      throw new Error("Incomplete group listing");
    }
  }
  throw new Error("Group listing exceeds pagination limit");
}

function circleDirectory(groups) {
  const children = new Map();
  for (const id of publicCircles) {
    const group = groups.get(id);
    if (group?.visibility_level !== 0) continue;
    const bio = typeof group.bio_raw === "string" ? group.bio_raw.replace(/\r\n/g, "\n") : "";
    const parentLines = bio.match(/^[ \t]*Parent Circle:[^\n]*/gim) ?? [];
    let parent = parentLines.length === 1
      ? /^Parent Circle:[ \t]*@([a-z0-9_-]+)[ \t]*$/i.exec(parentLines[0].trim())?.[1]
      : undefined;

    if (parentLines.length === 0) {
      if (id === root) parent = null;
      // Remove the override when Discourse declares the approved parent.
      if (id === adamsStreet) parent = "dev";
    }
    if (parent === undefined || (id === root && parent !== null)) continue;

    const sections = bio.split(/^ {0,3}#{1,6}[ \t]+/m).slice(1);
    const aimSection = sections.find((section) => /^Aim(?:[ \t]+#+)?[ \t]*\n/i.test(section));
    let aim = aimSection?.slice(aimSection.indexOf("\n") + 1).trim() ?? "";
    if (!aim && id === adamsStreet) {
      // This bio still uses an inline Aim label.
      aim = /^Aim:[ \t]*(.+)$/im.exec(bio)?.[1].trim().replace(/^\*\*(.+)\*\*$/, "$1") ?? "";
    }

    const email = typeof group.incoming_email === "string"
      ? group.incoming_email
        .split("|")
        .map((alias) => alias.trim())
        .find((alias) => /^[a-z0-9]+(?:[._+-][a-z0-9]+)*@valleyhousing\.coop$/i.test(alias)) ?? null
      : null;
    const name = typeof group.full_name === "string" && group.full_name.trim()
      ? group.full_name.trim()
      : id;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push({ id, name, parent, aim, email });
  }

  // A single parent per entry and traversal from Mission exclude cycles and orphans.
  const result = [];
  let level = children.get(null) ?? [];
  for (let depth = 1; depth <= 5 && level.length; depth++) {
    result.push(...level);
    level = level.flatMap(({ id }) => children.get(id) ?? []);
  }
  return result;
}
