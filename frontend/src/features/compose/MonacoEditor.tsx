import { useEffect, useMemo, useRef, useState } from 'react'
import Editor, { loader, type OnMount } from '@monaco-editor/react'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'

type MonacoWorkerScope = { MonacoEnvironment: { getWorker(): Worker } }
;(self as unknown as MonacoWorkerScope).MonacoEnvironment = { getWorker: () => new EditorWorker() }
loader.config({ monaco })

function registerLanguageOnce(id: string, def: monaco.languages.ILanguageExtensionPoint, tokens: monaco.languages.IMonarchLanguage) {
  if (!monaco.languages.getLanguages().some((language) => language.id === id)) {
    monaco.languages.register(def)
    monaco.languages.setMonarchTokensProvider(id, tokens)
  }
}

registerLanguageOnce('yaml', { id: 'yaml', extensions: ['.yaml', '.yml'], aliases: ['YAML', 'yaml'] }, {
  tokenizer: {
    root: [
      [/^\s*#.*/, 'comment'],
      [/[&*][\w.-]+/, 'type.identifier'],
      [/!\S+/, 'type'],
      [/(^|\s)(true|false|null|yes|no|on|off)(?=\s|$)/i, 'keyword'],
      [/(^|\s)-?\d+(\.\d+)?(?=\s|$)/, 'number'],
      [/"([^"\\]|\\.)*"/, 'string'],
      [/'[^']*'/, 'string'],
      [/^[\t ]*[^\s:#][^:#]*?(?=\s*:)/, 'key'],
      [/[{}[\],]/, 'delimiter.bracket'],
      [/:/, 'delimiter'],
    ],
  },
})

registerLanguageOnce('json', { id: 'json', extensions: ['.json'], aliases: ['JSON', 'json'] }, {
  tokenizer: {
    root: [
      [/"([^"\\]|\\.)*"(?=\s*:)/, 'key'],
      [/"([^"\\]|\\.)*"/, 'string'],
      [/\b(true|false|null)\b/, 'keyword'],
      [/-?\d+(\.\d+)?([eE][+-]?\d+)?/, 'number'],
      [/[{}[\],:]/, 'delimiter'],
    ],
  },
})

registerLanguageOnce('ini', { id: 'ini', extensions: ['.ini', '.conf', '.cfg', '.env', '.toml', '.properties'], aliases: ['INI', 'ini'] }, {
  tokenizer: {
    root: [
      [/^\s*[#;].*$/, 'comment'],
      [/^\s*\[[^\]]+\]/, 'type.identifier'],
      [/^[\t ]*[A-Za-z0-9_.-]+(?=\s*=)/, 'key'],
      [/"([^"\\]|\\.)*"/, 'string'],
      [/'[^']*'/, 'string'],
      [/\b(true|false)\b/i, 'keyword'],
      [/\b-?\d+(\.\d+)?\b/, 'number'],
      [/=/, 'delimiter'],
    ],
  },
})

const BASE_OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions = {
  minimap: { enabled: false },
  fontSize: 13,
  lineHeight: 21,
  automaticLayout: true,
  wordWrap: 'off',
  tabSize: 2,
  insertSpaces: true,
  formatOnPaste: true,
  scrollBeyondLastLine: false,
  find: { addExtraSpaceOnTop: false },
}

export default function MonacoEditor({
  value,
  onChange,
  language = 'yaml',
  height = 'calc(100vh - 210px)',
  readOnly = false,
  onSave,
}: {
  value: string
  onChange?: (value: string) => void
  language?: string
  height?: string | number
  readOnly?: boolean
  onSave?: () => void
}) {
  const [isDark, setIsDark] = useState(() => document.documentElement.dataset.theme === 'dark')
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave

  useEffect(() => {
    const root = document.documentElement
    const observer = new MutationObserver(() => {
      setIsDark(root.dataset.theme === 'dark')
    })
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  const options = useMemo<monaco.editor.IStandaloneEditorConstructionOptions>(() => ({
    ...BASE_OPTIONS,
    readOnly,
  }), [readOnly])

  const handleMount: OnMount = (editor) => {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      onSaveRef.current?.()
    })
  }

  return (
    <Editor
      height={height}
      theme={isDark ? 'vs-dark' : 'vs'}
      language={language}
      value={value}
      onChange={(next) => onChange?.(next ?? '')}
      onMount={handleMount}
      options={options}
    />
  )
}
