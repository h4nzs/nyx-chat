// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT laporan] Payload webhook Discord TANPA identitas.
 *
 * Sebelumnya laporan mengirim `reporter.id`, `reportedUserId`, dan device info
 * ke webhook pihak ketiga. Itu memetakan "siapa melaporkan siapa" di Discord —
 * bertentangan langsung dengan janji zero-knowledge. Detail lengkap sekarang
 * disimpan ter-seal di server; Discord hanya menerima id laporan opaque,
 * jenisnya, dan waktu supaya operator bisa mencocokkan notifikasi dengan
 * baris di konsol admin.
 */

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

/** Bangun payload yang dijamin tidak memuat userId/device info. */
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
