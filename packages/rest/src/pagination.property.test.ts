import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { nextLink } from "./pagination.ts";

const QueryText = Schema.String.check(Schema.isPattern(/^[a-z0-9,;"'=&%: ]{0,8}$/));

const Rel = Schema.Literals(["next", "Next", "NEXT", "prev", "last", "first", "nextpage"]);

const Link = Schema.Struct({
  path: Schema.String.check(Schema.isPattern(/^\/[a-z0-9,;"'=]{0,6}$/)),
  query: QueryText,
  rels: Schema.Array(Rel).check(Schema.isBetweenLength(1, 3)),
  quoted: Schema.Boolean,
  title: Schema.optionalKey(
    Schema.Union([
      Schema.String.check(Schema.isPattern(/^[a-z ,;="]{0,8}$/)),
      Schema.Literals(["see rel=next", 'rel="next"', "rel=next; x"]),
    ]),
  ),
  extra: Schema.optionalKey(Schema.Literals(['data-rel="next"', "xrel=next", "rel-type=next"])),
  separator: Schema.Literals([",", ", ", " ,  "]),
});

type Link = typeof Link.Type;

const targetOf = (link: Link) => `https://api.example.com${link.path}?q=${link.query}`;

const formatLink = (link: Link) => {
  const relValue = link.rels.join(" ");
  const rel = link.quoted || link.rels.length > 1 ? `rel="${relValue}"` : `rel=${relValue}`;
  const title =
    link.title === undefined ? "" : `; title="${link.title.replaceAll('"', String.raw`\"`)}"`;
  const extra = link.extra === undefined ? "" : `; ${link.extra}`;

  return `<${targetOf(link)}>${title}${extra}; ${rel}`;
};

const formatHeader = (links: ReadonlyArray<Link>) =>
  links.map((link, index) => (index === 0 ? "" : link.separator) + formatLink(link)).join("");

describe("nextLink", () => {
  it.prop(
    "returns the target of the first link whose rel includes next, in any case, whatever commas, quotes, semicolons and rel= text the other parameters hold",
    [Schema.Array(Link).check(Schema.isMaxLength(4))],
    ([links]) => {
      const next = links.find((link) => link.rels.some((rel) => rel.toLowerCase() === "next"));

      expect(nextLink(formatHeader(links))).toBe(next === undefined ? undefined : targetOf(next));
    },
    { arbitrary: { runs: 200 } },
  );
});
