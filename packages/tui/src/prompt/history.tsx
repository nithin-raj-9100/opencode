import path from "path"
import { measureEditText, type WidthMethod } from "@opentui/core"
import { createStore, produce, unwrap } from "solid-js/store"
import type { PromptInput } from "@opencode/schema"
import type { Types } from "effect"
import { Hash } from "@opencode/util/hash"
import { createSimpleContext } from "../context/helper"
import { useTuiPaths } from "../context/runtime"
import { appendText, readText, writeText } from "../util/persistence"
import { promptOffsetIndex } from "./display"

export type PastedText = {
  text: string
  source: {
    start: number
    end: number
    text: string
  }
}

// `path` is the local file a pasted attachment was read from. It stays in the TUI.
export type PromptFile = Types.DeepMutable<PromptInput.FileAttachment> & { path?: string }

export type PromptInfo = Types.DeepMutable<Pick<PromptInput.Prompt, "text" | "agents" | "skills">> & {
  files?: PromptFile[]
  pasted: PastedText[]
  mode?: "normal" | "shell"
}

export type PromptPartRef = {
  type: "file" | "agent" | "skill" | "pasted"
  index: number
}

// A chip's extmark data. Undo restores it with the mark, so a restored chip keeps its part.
export type ChipData = {
  file?: PromptFile
  agent?: NonNullable<PromptInfo["agents"]>[number]
  skill?: NonNullable<PromptInfo["skills"]>[number]
}

export const emptyPrompt = (): PromptInfo => ({ text: "", files: [], agents: [], skills: [], pasted: [] })

// Part ranges are textarea offsets, so shift by the measured offset rather than string length.
export function appendPrompt(prompt: PromptInfo, following: PromptInfo, widthMethod: WidthMethod): PromptInfo {
  const text = prompt.text ? `${prompt.text}\n\n` : ""
  const offset = measureEditText(text, { widthMethod })
  const shift = <T extends { start: number; end: number }>(range: T, by: number) => ({
    ...range,
    start: range.start + by,
    end: range.end + by,
  })
  const mentions = <T extends { mention?: { start: number; end: number } }>(
    items: T[] | undefined,
    next: T[] | undefined,
  ) => [
    ...(items ?? []).map((item) => ({ ...item, mention: item.mention && shift(item.mention, 0) })),
    ...(next ?? []).map((item) => ({ ...item, mention: item.mention && shift(item.mention, offset) })),
  ]
  return {
    text: text + following.text,
    files: mentions(prompt.files, following.files),
    agents: mentions(prompt.agents, following.agents),
    skills: mentions(prompt.skills, following.skills),
    pasted: [
      ...prompt.pasted.map((part) => ({ ...part, source: shift(part.source, 0) })),
      ...following.pasted.map((part) => ({ ...part, source: shift(part.source, offset) })),
    ],
  }
}

/**
 * Removes a prompt an undo or revert appended, leaving anything typed after it. It only removes the
 * text when it is still where {@link appendPrompt} put it, so edited prompts are left alone.
 * Chips and pasted text inside the removed range go with it, and later ranges shift left.
 */
export function removePrompt(
  prompt: PromptInfo,
  removed: PromptInfo,
  at: number,
  widthMethod: WidthMethod,
): PromptInfo {
  if (!removed.text || prompt.text.slice(at, at + removed.text.length) !== removed.text) return prompt
  const end = at + removed.text.length
  const separator = at >= 2 && prompt.text.slice(at - 2, at) === "\n\n"
  const start = separator ? at - 2 : at
  const prefix = prompt.text.slice(0, start)
  const suffix = prompt.text.slice(end)
  const joiner = prefix && suffix && !prefix.endsWith("\n") && !suffix.startsWith("\n") ? "\n\n" : ""
  const text = prefix + joiner + suffix
  const from = measureEditText(prompt.text.slice(0, start), { widthMethod })
  const to = measureEditText(prompt.text.slice(0, end), { widthMethod })

  // A range that overlaps the removed prompt belongs to it; one after it moves by the same edit.
  const shift = <T extends { start: number; end: number }>(range: T): T | undefined => {
    if (range.start < to && range.end > from) return
    if (range.start < from) return { ...range }
    const move = (offset: number) => {
      const oldIndex = promptOffsetIndex(prompt.text, offset, widthMethod)
      return measureEditText(text.slice(0, start + joiner.length + (oldIndex - end)), { widthMethod })
    }
    return { ...range, start: move(range.start), end: move(range.end) }
  }

  return {
    ...prompt,
    text,
    files: prompt.files?.flatMap((part) => {
      if (!part.mention) return [part]
      const mention = shift(part.mention)
      return mention ? [{ ...part, mention }] : []
    }),
    agents: prompt.agents?.flatMap((part) => {
      if (!part.mention) return [part]
      const mention = shift(part.mention)
      return mention ? [{ ...part, mention }] : []
    }),
    skills: prompt.skills?.flatMap((part) => {
      if (!part.mention) return [part]
      const mention = shift(part.mention)
      return mention ? [{ ...part, mention }] : []
    }),
    pasted: prompt.pasted.flatMap((part) => {
      const source = shift(part.source)
      return source ? [{ ...part, source }] : []
    }),
  }
}

export const MAX_HISTORY_ENTRIES = 50

export function parsePromptHistory(text: string) {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return parsePromptInfo(JSON.parse(line))
      } catch {
        return undefined
      }
    })
    .filter((line): line is PromptInfo => line !== undefined)
    .slice(-MAX_HISTORY_ENTRIES)
}

export function isDuplicateEntry(previous: PromptInfo | undefined, next: PromptInfo): boolean {
  if (!previous) return false
  return JSON.stringify(previous) === JSON.stringify(next)
}

export function parsePromptInfo(value: unknown): PromptInfo | undefined {
  if (!value || typeof value !== "object") return
  const input = value as Record<string, unknown>
  if (typeof input.text !== "string" || !Array.isArray(input.pasted)) return
  return input as PromptInfo
}

export function promptHistoryScope(directory: string | undefined): string {
  return directory ?? ""
}

const { use: useHistoryEntries, provider: PromptHistoryProvider } = createSimpleContext({
  name: "PromptHistory",
  init: () => {
    const paths = useTuiPaths()
    // Pre-scoping history lived in one global file; it seeds a directory the first
    // time that directory is used, so upgrading does not empty the composer's recall.
    const legacyPath = path.join(paths.state, "prompt-history.jsonl")
    const scopePath = (scope: string) =>
      path.join(paths.state, "prompt-history", `${scope ? Hash.fast(scope) : "global"}.jsonl`)

    const [store, setStore] = createStore({ history: {} as Record<string, PromptInfo[]> })
    const loading = new Map<string, Promise<void>>()

    function entries(scope: string) {
      return store.history[scope] ?? []
    }

    function persist(scope: string, lines: PromptInfo[]) {
      return writeText(scopePath(scope), lines.map((line) => JSON.stringify(line)).join("\n") + "\n").catch(() => {})
    }

    // The provider is an app singleton, so scopes are loaded lazily on first use
    // rather than at mount. Consumers call ensure() when their directory changes so
    // the read has settled before the first arrow press.
    function ensure(scope: string) {
      const inflight = loading.get(scope)
      if (inflight) return inflight
      const task = (async () => {
        const scoped = parsePromptHistory(await readText(scopePath(scope)).catch(() => ""))
        if (scoped.length > 0) {
          setStore("history", scope, scoped)
          // Rewrite valid retained entries to self-heal corruption and enforce the limit.
          await persist(scope, scoped)
          return
        }
        const seed = parsePromptHistory(await readText(legacyPath).catch(() => ""))
        setStore("history", scope, seed)
        if (seed.length > 0) await persist(scope, seed)
      })()
      loading.set(scope, task)
      return task
    }

    return {
      ensure,
      entries,
      append(scope: string, item: PromptInfo) {
        void ensure(scope)
        const entry = structuredClone(unwrap(item))
        if (isDuplicateEntry(entries(scope).at(-1), entry)) return
        let trimmed = false
        setStore(
          produce((draft) => {
            const list = (draft.history[scope] ??= [])
            list.push(entry)
            if (list.length > MAX_HISTORY_ENTRIES) {
              draft.history[scope] = list.slice(-MAX_HISTORY_ENTRIES)
              trimmed = true
            }
          }),
        )

        if (trimmed) {
          void persist(scope, entries(scope))
          return
        }
        appendText(scopePath(scope), JSON.stringify(entry) + "\n").catch(() => {})
      },
    }
  },
})

export { PromptHistoryProvider }

export function usePromptHistory(currentDraft = emptyPrompt) {
  const history = useHistoryEntries()
  // Recall keeps one cursor and one pre-browse draft per directory scope.
  const cursors = new Map<string, { index: number; draft?: PromptInfo }>()
  function reset(scope?: string) {
    if (scope === undefined) cursors.clear()
    else cursors.delete(scope)
  }
  return {
    ensure(scope: string) {
      return history.ensure(scope)
    },
    move(scope: string, direction: 1 | -1, input: string) {
      void history.ensure(scope)
      const entries = history.entries(scope)
      const cursor = cursors.get(scope) ?? { index: 0 }
      const next = cursor.index + direction
      if (next < -entries.length || next > 0) return
      if (cursor.index < 0 && input && entries.at(cursor.index)?.text !== input) return
      if (cursor.index === 0) cursor.draft = structuredClone({ ...currentDraft(), text: input })
      cursor.index = next
      cursors.set(scope, cursor)
      if (next !== 0) {
        const entry = entries.at(next)
        return entry ? { ...emptyPrompt(), ...structuredClone(unwrap(entry)) } : undefined
      }
      const restored = cursor.draft
      cursor.draft = undefined
      return restored
    },
    reset,
    append(scope: string, item: PromptInfo) {
      reset(scope)
      history.append(scope, item)
    },
  }
}
