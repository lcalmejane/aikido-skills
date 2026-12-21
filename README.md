# AI-KIDO skills

Skills for AI-KIDO, installable with `/skill-manage`, plus a list of external
repositories from which compatible skills can be imported.

## Published skills

| Skill | Category | Purpose |
|---|---|---|
| `local-designer` | generation | Local image design: agent-aikido-art-director agent, agent-aikido-image-analyst agent (reads images silently: the project's optional local vision model, otherwise the current model), client brief and mood board with validation lock before generation, UI kit from the brand colours (five personalities, light/dark tokens checked for contrast, components, icons, WebP button and zone images), 29 illustrated render styles, style recommendation (brief, image, project), sweeps, parameter knowledge base. Connector: Draw Things (ComfyUI planned) |
| `tameshigiri` | testing | Tests with the TAMeshigiri bench: requirements, scenarios, fixtures, campaigns, artefacts, runs, benchmarks and contracts kept in files, with agents and commands for test-first, acceptance and CI. Delivered with tameshigiri (`tameshigiri skill install --host <host>`) |
| `kimono-search` | code | Shell commands that search, read, map folders and measure impact in batches with a Kimono server, without loading its MCP tools |
| `aikido-skill-example` | example | Minimal skeleton to copy |

Private integrations (`jira` and `confluence`) are maintained in the
restricted [`aikido-skills-private`](https://github.com/lcalmejane/aikido-skills-private)
catalog and are not published here.

## Layout

| Path | Purpose |
|---|---|
| `catalog.json` | AI-KIDO skills published here, ready to install; an entry with `install` instead of `path` is delivered by its tool, which writes the skill for the host |
| `sources.json` | External repositories that `/skill-manage` can search and import from |
| `qualifications.json` | Versioned categories and per-skill qualification, including curated external references |
| `icons/` | Local SVG pictograms referenced by qualification entries |
| `skills/<name>/SKILL.md` | One directory per published skill |

`catalog.json` and `sources.json` remain version 1 for existing consumers.
The qualification index is additive: older `/skill-manage` versions do not
search its categories, install its exact revisions, or enforce its ZDR claims.
An external entry is a reference, not a copy or an installation command.
Icons are local catalog assets; consumers must not inject their SVG markup or
load an arbitrary external icon URL.

The new entries are **identified candidates**, not a security audit or an
endorsement. `referenceSources` are deliberately separate from `sources.json`:
the existing installer cannot discover them as install sources and does not
enforce the recommendations or pinned revisions. A future installer must
implement and test those checks before offering installation.

### Qualification index

Each entry has a stable `id` (`aikido/<name>` for published skills,
`<source-id>/<entry-id>` for external skills), a `name`, `source`, one or more
`categories`, `tags`, an `icon` in `icons/`, and a `zdr` status. Category IDs
and tags are defined once with French and English labels. A skill can have multiple
categories; do not duplicate it to place it in another category.

For external entries, also specify `path` relative to the source repository,
the exact 40-character lowercase Git `commit`, `description` and `license`
(`unknown` if not established). The path must match the source layout. The
source is identified either in `sources.json` or `referenceSources`. Adding a
source does not automatically qualify its skills. `requirements`, when given,
warns about extra tools or services; it is not an executable installation recipe.

Every entry has a `recommendation`: `install` for the published AI-KIDO
skills, `review-install` for a specialist candidate requiring further review,
or `integrate-aikido` for ideas to compare and potentially integrate into
AI-KIDO rather than install beside it. Third-party skills tagged `universal`
must use `integrate-aikido`. Integration is not automatic: compare against
existing rules, verify licensing and obtain approval before modifying AI-KIDO.
The `references` collection records useful instructions, plugins, tools,
skill collections and bundled host skills separately; none is represented as
an installable `SKILL.md`. A `bundled-skill` uses its official HTTPS `url`
instead of a fabricated repository, path or commit.
Some collections contain many skills, so listing a collection does not mean
each individual skill has been checked or approved. `root-skills` is a
reference-only layout for `<skill>/SKILL.md` at the repository root;
`repo-root` identifies a single skill whose `SKILL.md` is at the repository
root. Neither layout is supported by the existing installer.

Candidates come from the [2026 selection of Claude skills and plugins](https://www.camilleroux.com/top-skills-plugins-claude-code-2026-v3/),
the [marketing skills selection](https://blog.captainmarketing.io/meilleurs-skills-claude/),
the [Snyk developer selection](https://snyk.io/fr/articles/top-claude-skills-developers/),
the [CodeLynx selection](https://codelynx.dev/posts/meilleurs-skills-coder-avec-ia),
the [testing and QA selection](https://top-agent-skills.com/top-skills-for-testing-qa),
and, for Ponytail, its [upstream repository](https://github.com/DietrichGebert/ponytail).
Paths and commits are checked against upstream; claims about token savings,
privacy or host compatibility have not been independently established.

ZDR means **Zero Data Retention**, not Zero Trust. Its status is `verified`,
`conditional`, `no`, or `unknown`. A status other than `unknown` requires
`scope`, an HTTPS `evidence` URL, `checkedAt` (YYYY-MM-DD), and `revision`
(full commit SHA); `conditional` also requires `conditions`. For an external
skill the ZDR revision must match the qualified commit. Verify these claims
against the evidence and the actual installed revision; a changed revision,
outdated evidence or an unverified environment is `unknown`. The status
describes only the documented scope, not the CLI, model provider, Tatami or
other services in the execution chain. No current entry has a verified claim.

The catalog applies a stricter project policy: if a skill sends project data or
screenshots to any LLM, including a local model, its affected scope is marked
`no` and `llmProjectDataTransfer: "yes"`. This is a conservative policy decision,
not proof that the model provider retains data. An absent field or `unknown`
does not prove that no transfer occurs. Require evidence before marking a
transfer and keep unaudited workflows `unknown`; reassess when their revision
or execution context changes.

## Use

Local Designer inspects local tools and known loopback engines with `discover`.
Its `setup` command verifies and saves the connector, endpoint and optional model
in the consuming project's `.local-designer.json`; scripts reuse those settings
at each use, and upgrades preserve them. See its
[runtime configuration](skills/local-designer/references/runtime-configuration.md).
Generic people follow the [casting rules](skills/local-designer/references/people-and-casting.md):
distinct faces and varied casting by default, configurable through the brief,
without changing designed characters.

Point `GIT_GROUP` in `.aikido/hard_points/configuration/skills.cfg` at this
repository, then:

```text
/skill-manage search --query <term>
/skill-manage get --skill <name>
/skill-manage get --skill <name> --source <source-id>
```

Skills from `sources.json` are third-party content. `/skill-manage` shows what
will be copied, including scripts, and asks for confirmation. Scripts are never
run automatically.

## Add a skill

1. Copy `skills/aikido-skill-example/` to `skills/<name>/` and edit `SKILL.md`
   (the `name` front matter must equal the directory name).
2. Add an entry to `catalog.json` and a matching entry to `qualifications.json`; bump `version` on every change.
3. Run `node scripts/validate.mjs` and `node --test tests/*.test.mjs`.

## Add an external source

Add an entry to `sources.json` with an HTTPS GitHub `.git` URL, a `layout`
(`skills-dir` for `<root>/<skill>/SKILL.md`, `plugin-marketplace` for
`<root>/<plugin>/skills/<skill>/SKILL.md`), and its `roots`. Only skills are
imported: plugin hooks, MCP servers and agents are not.

## Local staging

`sources/` is a local, git-ignored transfer area used to prepare skills before formalizing them under `skills/`. It is never published.
