// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

const KEY = process.env.INDEXNOW_API_KEY

if (!KEY) {
  console.warn('⚠️ [IndexNow] INDEXNOW_API_KEY not set, skipping ping.')
  process.exit(0)
}

const SITES = [
  {
    host: 'nyx.example',
    urls: [
      'https://nyx.example/',
      'https://nyx.example/privacy',
      'https://nyx.example/help',
      'https://nyx.example/security',
      'https://nyx.example/hall-of-fame',
      'https://nyx.example/licensing'
    ]
  },
  {
    host: 'app.nyx.example',
    urls: [
      'https://app.nyx.example/login',
      'https://app.nyx.example/register',
      'https://app.nyx.example/migrate-receive'
    ]
  }
]

async function pingIndexNow() {
  console.log('\n🚀 [IndexNow] Starting the search-engine ping...')

  for (const site of SITES) {
    console.log(`\n📡 Sending ping for host: ${site.host}`)

    const payload = {
      host: site.host,
      key: KEY,
      urlList: site.urls
    }

    try {
      const response = await fetch('https://api.indexnow.org/indexnow', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8'
        },
        body: JSON.stringify(payload)
      })

      if (response.status === 200 || response.status === 202) {
        console.log(`✅ [Success] URL for ${site.host} accepted! (HTTP ${response.status})`)
      } else {
        console.error(`❌ [Failed] Host ${site.host} rejected. HTTP code: ${response.status}`)

        if (response.status === 400) console.error('   Reason: Invalid JSON format.')
        if (response.status === 403)
          console.error(`   Reason: IndexNow key file not found at https://${site.host}/`)
        if (response.status === 422) console.error('   Reason: Some URL does not match the host.')
        if (response.status === 429) console.error('   Reason: Too many requests (spam).')
      }
    } catch (error) {
      console.error(
        `❌ [System Error] Failed to contact the server while pinging ${site.host}:`,
        error.message
      )
    }
  }
  console.log('\n🏁 [IndexNow] Done!\n')
}

pingIndexNow()
