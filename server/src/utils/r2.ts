import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommandInput } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { env } from '../config.js'

/**
 * [docs/41 §6.6] Endpoint efektif object storage.
 *
 * Produksi memakai R2 (`https://<account>.r2.cloudflarestorage.com`), tetapi
 * jalur sukses (presign → PUT → GET → HEAD) hanya bisa diuji tanpa akun R2 bila
 * endpoint bisa diarahkan ke MinIO. `R2_ENDPOINT` adalah seam itu; kosong =
 * perilaku lama persis. Trailing slash dibuang supaya SDK tidak menghasilkan
 * `//bucket` saat `forcePathStyle` aktif.
 */
export function resolveR2Endpoint(input: { r2Endpoint?: string; r2AccountId?: string }): string {
  const explicit = (input.r2Endpoint || '').trim().replace(/\/+$/, '')
  if (explicit) return explicit
  return `https://${input.r2AccountId || ''}.r2.cloudflarestorage.com`
}

export const s3Client = new S3Client({
  // MinIO menandatangani dengan region nyata (`us-east-1` bawaan) dan menolak
  // SigV4 ber-region `auto`; R2 justru memakai `auto`. Region ikut endpoint:
  // seam uji tidak boleh mengubah perilaku produksi.
  region: env.r2Endpoint ? 'us-east-1' : 'auto',
  endpoint: resolveR2Endpoint(env),
  credentials: {
    accessKeyId: env.r2AccessKeyId,
    secretAccessKey: env.r2SecretAccessKey
  },
  forcePathStyle: true
})

/**
 * Kredensial R2 lengkap? Presign tanpa nilai ini hanya menghasilkan 500 dari
 * SDK ("No value provided for input HTTP label: Bucket") — di e2e/CI itu
 * tampak seperti bug klien. Semua rute yang mem-presign WAJIB memeriksa ini
 * lebih dulu dan menjawab 503 dengan kode yang bisa dibaca.
 */
export const r2Configured = (): boolean =>
  // `R2_ENDPOINT` eksplisit menggantikan account id: MinIO tidak punya account
  // id, jadi tanpa ini seam uji selalu dijawab 503 oleh rute yang mem-presign.
  Boolean((env.r2AccountId || env.r2Endpoint) && env.r2AccessKeyId && env.r2SecretAccessKey && env.r2BucketName)

// Generate URL upload yang valid selama 5 menit (default)
// urlTtl: Berapa lama LINK upload valid (detik)
// contentLength: Ukuran body yang diizinkan. WAJIB untuk upload dari klien:
//   nilainya ikut ditandatangani (`X-Amz-SignedHeaders` berisi
//   `content-length`), jadi R2 menolak PUT yang body-nya lebih besar/kecil dari
//   yang disetujui server — bukan sekadar percaya `fileSize` dari body request.
// deleteAt: Kapan FILE harus dianggap kadaluarsa (untuk Lifecycle Rules / Metadata)
export const getPresignedUploadUrl = async (key: string, contentType: string, urlTtl: number = 600, contentLength?: number, deleteAt?: Date) => {
  const commandInput: PutObjectCommandInput = {
    Bucket: env.r2BucketName,
    Key: key,
    ContentType: contentType,
    // [FIX] Ensure we don't include checksums in the signature as the frontend won't send them
    ChecksumAlgorithm: undefined 
  };

  // [AUDIT 2026-10-24] Ukuran ditetapkan server (lihat utils/uploadLimits.ts).
  if (typeof contentLength === 'number' && contentLength > 0) {
    commandInput.ContentLength = contentLength;
  }

  // Jika ada jadwal penghapusan (Disappearing Messages / Cleanup)
  // Kita pasang Custom Metadata 'delete-at'. 
  // NOTE: Kita tidak pakai 'Expires' header di sini karena AWS SDK akan memaksa header tersebut masuk ke signature,
  // yang menyebabkan error 403 (CORS/Signature Mismatch) jika browser tidak mengirim header 'Expires'.
  if (deleteAt) {
    commandInput.Metadata = {
      'delete-at': deleteAt.toISOString()
    };
  }

  const command = new PutObjectCommand(commandInput)

  const url = await getSignedUrl(s3Client, command, {
    expiresIn: urlTtl, 
    // Kita hanya mengunci content-type. Header lain seperti 'host' akan diurus SDK.
    signableHeaders: new Set(['content-type'])
  })

  return url
}

// [docs/31 §31.6 fase 3] URL unduh presigned untuk objek privat (mis. backup).
// Tidak menandatangani header Content-Type/Checksum apa pun, sehingga klien
// boleh mengirim `Range` untuk membaca arsip per frame tanpa mematahkan signature.
export const getPresignedDownloadUrl = async (key: string, urlTtl: number = 300) => {
  const command = new GetObjectCommand({
    Bucket: env.r2BucketName,
    Key: key
  })

  return await getSignedUrl(s3Client, command, { expiresIn: urlTtl })
}

/**
 * [docs/10 §10.13] Tulis objek dari sisi server (bukan presign) — dipakai job
 * snapshot log KT: berkasnya ada di host, bukan di browser, jadi tidak ada
 * gunanya membuat URL bertanda tangan.
 */
export const putR2Object = async (key: string, body: Uint8Array, contentType = 'application/octet-stream') => {
  const command = new PutObjectCommand({
    Bucket: env.r2BucketName,
    Key: key,
    Body: body,
    ContentType: contentType
  })

  return await s3Client.send(command)
}

/**
 * Daftar objek di bawah satu prefix (dipakai retensi snapshot). Dipaginasi
 * penuh: satu halaman hanya memuat 1000 kunci, dan retensi yang diam-diam
 * berhenti di halaman pertama adalah cara paling halus kehilangan riwayat.
 */
export const listR2Objects = async (
  prefix: string,
): Promise<Array<{ key: string; lastModified?: Date; size?: number }>> => {
  const out: Array<{ key: string; lastModified?: Date; size?: number }> = []
  let continuationToken: string | undefined

  do {
    const page = await s3Client.send(new ListObjectsV2Command({
      Bucket: env.r2BucketName,
      Prefix: prefix,
      ContinuationToken: continuationToken
    }))
    for (const object of page.Contents ?? []) {
      if (object.Key) {
        out.push({ key: object.Key, lastModified: object.LastModified, size: object.Size })
      }
    }
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined
  } while (continuationToken)

  return out
}

/**
 * [docs/40 §40.6] HEAD objek — keberadaan + ukuran tanpa mengunduh isinya.
 *
 * Dipakai `POST /link/history/ready`: presigned PUT hanya mengikat ukuran di
 * tanda tangan, jadi tanpa pemeriksaan ini klien (atau perantara) bisa
 * mendaftarkan pointer `{size, digest, sealedKey}` untuk objek yang tidak pernah
 * ada / berukuran lain, dan perangkat baru baru tahu setelah mengunduh.
 *
 * `null` = objek tidak ada (404/NotFound). Error lain (kredensial, jaringan)
 * dilempar: menganggapnya "tidak ada" akan menyalahkan klien atas kegagalan
 * infrastruktur.
 */
export const headR2Object = async (key: string): Promise<{ contentLength: number } | null> => {
  try {
    const head = await s3Client.send(new HeadObjectCommand({
      Bucket: env.r2BucketName,
      Key: key
    }))
    return { contentLength: typeof head.ContentLength === 'number' ? head.ContentLength : 0 }
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
    const name = (error as { name?: string }).name
    if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') return null
    throw error
  }
}

// Hapus file
export const deleteR2File = async (key: string) => {
  const command = new DeleteObjectCommand({
    Bucket: env.r2BucketName,
    Key: key
  })

  return await s3Client.send(command)
}

export interface DeleteObjectsFailure { Key?: string; Code?: string }

/**
 * S3/R2 bisa membalas HTTP 200 dengan `Errors` per objek. Baris ledger hanya
 * boleh dihapus bila SEMUA objek benar-benar terhapus; kalau tidak, key-nya
 * hilang dan blob tertinggal tanpa cara retry.
 */
export function deleteObjectsFailure(
  errors: DeleteObjectsFailure[] | undefined | null
): Error | null {
  if (!errors || errors.length === 0) return null
  const keys = errors
    .map((error) => error.Key)
    .filter((key): key is string => typeof key === 'string' && key.length > 0)
    .slice(0, 5)
  return new Error(
    `R2 delete gagal untuk ${errors.length} objek${keys.length ? `: ${keys.join(', ')}` : ''}`
  )
}

// Hapus BANYAK file sekaligus (Batch Delete)
export const deleteR2Files = async (keys: string[]) => {
  if (keys.length === 0) return

  const command = new DeleteObjectsCommand({
    Bucket: env.r2BucketName,
    Delete: {
      Objects: keys.map(Key => ({ Key })),
      Quiet: true
    }
  })

  const result = await s3Client.send(command)
  const failure = deleteObjectsFailure(result.Errors)
  if (failure) throw failure
  return result
}
