# Agent Memory Graph for Vice

Long-term memory of a code base for the AI agents you run in Vice: what each system does and why,
as a tree of small notes tied to the code. When the code a note is about changes, the note is
marked **stale** until someone checks it, so the memory cannot quietly go out of date.

| Tool | What it does |
| --- | --- |
| `agent-memory_open` | One node: its summary, note, linked code (stale or not) and the titles of its parts. Never the whole tree |
| `agent-memory_find` | Search titles, summaries, notes and linked symbol names |
| `agent-memory_write` | Add or change a node: summary, note, linked code, links, move, rename, mark reviewed, remove |
| `agent-memory_stale` | The nodes whose linked code changed or disappeared, or whose text names code that is gone |

About 800 tokens of tool definitions.

## The rules it keeps

- **Small nodes.** A summary is at most 280 characters, a note at most 4,000. Big topics become
  parts: `Roads / Mesh building`. An answer stays within a budget (400 tokens by default) and says
  what it left out.
- **Top down.** A new node needs a summary, and its parent must exist, so the tree stays readable.
- **Tied to the code.** Linked symbols are resolved by the compiler through Roslyn C#. A name with
  overloads links all of them. An ambiguous or unknown name writes nothing and lists the candidates.
- **Stale, not wrong.** Each link stores a hash of the code. When the code changes, the node shows
  what changed (`changed: Store.Report(Economy)`, `gone: …`). After checking, `reviewed: true` takes
  the current code as the new baseline.
- **Names in the text count too.** Code a summary or note names without linking it (`` `Grower.Tick` ``,
  `RoadNetwork.Rules`, `PlanRoad`) is recognized by the compiler when the node is written and
  tracked: the node goes stale when that code disappears. `Type.Member` whose type exists but member
  does not is reported right away (renamed, removed, or a typo). Words that are not code are ignored.
- **Cheap.** Opening a node never starts the compiler: stale marks are checked only while Code
  Intel already has the code base loaded. `agent-memory_stale` and "Check stale" load it on purpose.

It holds what the code means; the structure itself (references, callers, impact) comes from
Roslyn C#. `roslyn_fence` with `node` draws the fence of a node's code and shows which of its
symbols the fence holds and which files the node never names. Without Roslyn C# the memory still
works, just without links and stale marks.

## The tab

**Graph:** every node at once, colored by system. Lines show what is part of what, "see also" links
and notes about the same code; stale nodes get a red ring. Hover or click a node to light up its
neighbors; drag, zoom, search. **Tree:** the same nodes as an outline with part counts.

Click a node to read it: note, linked code, parts, links both ways and other notes about the same
code. Edit, add parts, mark reviewed.

## Where it is stored

In the project, next to the code it describes: `vice-memory/memory.json` (sorted, no machine paths).
Commit it and your team and their agents share the memory; a `git pull` that changes it is picked up
on the next read. Memories of the earlier Code Memory module (kept in its module data) move there on
first use.

## Requirements

Vice 0.2.0 or newer with Agent Tools. Roslyn C# for code links and stale marks.

## Develop

```
npm test
```
