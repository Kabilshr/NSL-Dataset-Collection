import type { View } from "../state/AppProvider";

export interface HashRoute {
  volunteerSessionId: string | null;
  view: View;
  reviewSessionId: string | null;
  vocabularySetId: string | null;
}

const KNOWN_VIEWS = new Set<View>([
  "collect",
  "recordings",
  "vocabulary",
  "explorer",
  "exports",
  "settings",
]);

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Parse `#/route/...` hashes, including `#/vocabulary/<encodedSetId>`. */
export function parseHashRoute(rawHash: string): HashRoute {
  const raw = rawHash.replace(/^#\/?/, "");
  const [hash = ""] = raw.split("?");
  const [part = "", ...rest] = hash.split("/");
  const id = rest[0] ?? "";
  if (part === "volunteer" && id) {
    return {
      volunteerSessionId: safeDecode(id),
      view: "collect",
      reviewSessionId: null,
      vocabularySetId: null,
    };
  }
  if (part === "vocabulary") {
    return {
      volunteerSessionId: null,
      view: "vocabulary",
      reviewSessionId: null,
      vocabularySetId: rest.length > 0 && rest.join("/") !== "" ? safeDecode(rest.join("/")) : null,
    };
  }
  const known = KNOWN_VIEWS.has(part as View) ? (part as View) : null;
  return {
    volunteerSessionId: null,
    // Keep the historical queue URL useful without exposing Review as a
    // separate destination; review is entered from a recording.
    view: known ?? (part === "review" ? "recordings" : part === "settings" ? "settings" : "collect"),
    reviewSessionId: part === "review" && id ? safeDecode(id) : null,
    vocabularySetId: null,
  };
}

export function vocabularyHash(setId: string | null): string {
  return setId ? `#/vocabulary/${encodeURIComponent(setId)}` : "#/vocabulary";
}

export function hashForRoute(route: HashRoute): string {
  if (route.reviewSessionId) return `#/review/${encodeURIComponent(route.reviewSessionId)}`;
  if (route.volunteerSessionId) return `#/volunteer/${encodeURIComponent(route.volunteerSessionId)}`;
  if (route.view === "vocabulary") return vocabularyHash(route.vocabularySetId);
  return `#/${route.view}`;
}

export function sameHashRoute(a: HashRoute, b: HashRoute): boolean {
  return (
    a.view === b.view &&
    a.volunteerSessionId === b.volunteerSessionId &&
    a.reviewSessionId === b.reviewSessionId &&
    a.vocabularySetId === b.vocabularySetId
  );
}
