import type { Port } from '../types'

const sameYearDateFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
const fullDateFormat = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })

export function formatBytes(value = 0) {
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.max(0, Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1))
  const amount = value / 1024 ** index
  return `${amount >= 10 || index === 0 ? amount.toFixed(0) : amount.toFixed(1)} ${units[index]}`
}

export function formatPercent(value = 0) {
  if (!Number.isFinite(value) || value < 0) return '0.0%'
  return `${value.toFixed(value < 1 ? 1 : 0)}%`
}

export function formatDate(value?: string) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1970) return '—'
  return date.getFullYear() === new Date().getFullYear() ? sameYearDateFormat.format(date) : fullDateFormat.format(date)
}

export function shortDigest(value?: string) {
  if (!value) return '—'
  const digestPart = value.includes('@') ? value.slice(value.lastIndexOf('@') + 1) : value
  const cleaned = digestPart.replace(/^sha256:/, '')
  return cleaned.length > 14 ? `sha256:${cleaned.slice(0, 12)}…` : digestPart
}

export function safeHttpUrl(raw?: string) {
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : ''
  } catch {
    return ''
  }
}

export function formatPorts(ports?: Port[]) {
  if (!ports || ports.length === 0) return '—'
  const seen = new Set<string>()
  const formatted: string[] = []
  for (const port of ports) {
    const proto = port.type && port.type !== 'tcp' ? `/${port.type}` : ''
    const label = port.publicPort ? `${port.publicPort}→${port.privatePort}${proto}` : `${port.privatePort}${proto}`
    if (!seen.has(label)) {
      seen.add(label)
      formatted.push(label)
    }
  }
  return formatted.length ? formatted.join(', ') : '—'
}

export function storageGet(key: string, fallback = '') {
  try {
    return window.localStorage.getItem(key) ?? fallback
  } catch {
    return fallback
  }
}

export function storageSet(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Ignore restricted storage environments.
  }
}
