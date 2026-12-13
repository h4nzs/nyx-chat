// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// The webhook payload carries no userId or device info: only the report id, kind and time.

export type ReportKind = 'USER' | 'BUG'

export interface DiscordReportPayload {
  username: string
  embeds: Array<{
    title: string
    color: number
    fields: Array<{ name: string; value: string; inline?: boolean }>
    timestamp: string
  }>
}

export function buildDiscordReportPayload(input: {
  reportId: string
  kind: ReportKind
  timestamp: Date
}): DiscordReportPayload {
  return {
    username: 'NYX Report Desk',
    embeds: [{
      title: input.kind === 'USER' ? '🚨 New user report' : '🐛 New bug report',
      color: input.kind === 'USER' ? 16711680 : 15158332,
      fields: [
        { name: 'Report ID', value: `\`${input.reportId}\``, inline: true },
        { name: 'Type', value: input.kind, inline: true },
        { name: 'Time', value: input.timestamp.toISOString(), inline: false },
      ],
      timestamp: input.timestamp.toISOString(),
    }],
  }
}
