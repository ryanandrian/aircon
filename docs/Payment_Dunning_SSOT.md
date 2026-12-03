# Aircon Payment & Dunning SSOT

Status: ACTIVE SSOT — iPaymu-only sandbox payment verified; production activation remains a merchant gate
Last reviewed: 2026-09-18
Updated: 2026-11-08 — bukti live periode tagihan PT Ase 8 Nov 2026 (WA tagihan = TIDAK ADA; email saja)
Application: https://airconet.id / https://app.airconet.id

## Authority and update rule

This document is the operational index for payment and subscription dunning. Provider facts come only from official iPaymu documentation or recorded live evidence. Aircon facts come from source code, database evidence, tests, and deployment output. Every billing change must update this document and the relevant provider specification in the same change.

## Active business lifecycle

Payment lifecycle:

`PENDING → PAID | FAILED | EXPIRED | REFUNDED`

A `PAID` payment activates or extends the tenant subscription exactly once. Callback retries must not repeat subscription activation, coupon redemption, or partner commission.

Tenant lifecycle:

`TRIAL → ACTIVE → PAST_DUE → SUSPENDED → marked for deletion → purged`

Basic is free forever when `nextDueDate` is null. There is no auto-charge; paid plans are manual checkout and manual renewal.
`CANCELLED` (usaha Berhenti) = status terminal yang bisa di-set admin; NON-usable sama
dengan SUSPENDED, tapi **bukan karena tunggakan** (pesan blokir dibedakan per status di
`tenantBlockedMessage`). Belum punya jalur purge otomatis. Usable = TRIAL / ACTIVE /
PAST_DUE (`isTenantUsable`, `src/lib/billing/gating-pure.ts`).

### Jalur pemulihan tenant terblokir (terverifikasi 2026-10-30)

- `getServerContext()` tetap menolak `SUSPENDED` dan `CANCELLED`; semua halaman/aksi operasional
  yang memakai konteks ini tetap tertutup. Status tenant tidak diubah untuk memberi akses sementara.
- Satu-satunya pengecualian UI adalah `/app/langganan`: `getBillingRecoveryContext()` mengembalikan
  konteks tenant + status tanpa meloloskan akses operasional. Shell recovery minimal tidak menampilkan
  navigasi operasional atau lonceng notifikasi tenant.
- `OWNER` pada tenant `SUSPENDED` dapat memulai checkout, melihat harga/kupon, dan melanjutkan order
  iPaymu yang belum lunas. Aksi server memakai konteks recovery, tetap memeriksa `OWNER`, dan tetap
  membatasi order ke tenant pemiliknya.
- `CANCELLED` dapat membuka halaman Langganan untuk melihat alasan/status dan tautan Kontak, tetapi
  UI maupun server action menolak pembayaran. Keputusan admin bukan tunggakan yang bisa disembuhkan
  dengan checkout.
- Login memakai `?error=suspended` / `?error=cancelled` untuk copy berbeda; error tak dikenal tidak
  ditampilkan mentah. Sesi yang tidak memiliki user tetap mengikuti redirect login/onboarding biasa.
- Verifikasi nyata: tenant demo Jaya Mandiri diubah ke SUSPENDED; pemilik dapat membuka Langganan,
  melakukan perpanjangan dengan diskon khusus, pembayaran berhasil, dan tenant kembali ACTIVE.
  Bukti ini memverifikasi alur pemulihan end-to-end untuk checkout tersebut.
- Implementasi: `src/lib/auth/context.ts`, `src/lib/auth/guard.ts`, `src/app/app/layout.tsx`,
  `src/app/app/langganan/page.tsx`, `src/app/app/langganan/actions.ts`, `src/app/login/page.tsx`.

Model berbayar TIDAK memakai masa trial — pembatasan paket gratis = kuota PlanConfig
(pelanggan & unit AC), dijaga `quota-guard.assertQuota`; field `trialEndsAt` tidak pernah
dievaluasi mesin manapun (fungsi `isTrialExpired`/`computeTrialEnd` hanya di-re-export).

## Gateway state

| Environment | Gateway | Status |
|---|---|---|
| Current Aircon VPS at last verified deploy | iPaymu sandbox | Active for controlled sandbox verification |
| iPaymu production | Not configured/approved | Not allowed |
| Legacy provider path | Removed from active source and payment data | Not available |

The active provider migration is complete in source and payment data. Production activation remains a separate gate: iPaymu merchant verification, production credentials, production domain/IP approval, and a controlled production smoke test.

## iPaymu redirect integration — verified facts

Official sources:
- https://docs.ipaymu.com/id/docs/signature
- https://docs.ipaymu.com/id/docs/payment/redirect-payment
- https://docs.ipaymu.com/id/docs/callback
- https://docs.ipaymu.com/id/docs/verification

Request:
- Sandbox base: `https://sandbox.ipaymu.com`
- Production base: `https://my.ipaymu.com`
- Endpoint: `POST /api/v2/payment`
- Request uses server-only VA/API key signature.
- Actual sandbox request accepted flat arrays: `product[]`, `qty[]`, `price[]`.
- Response contains `Data.SessionID` and `Data.Url`.
- `returnUrl` is browser navigation after hosted checkout.
- `notifyUrl` is server-to-server callback and never navigates the browser.
- `cancelUrl` is browser navigation for cancellation.

Callback:
- Sandbox delivered a JSON-shaped payload with `Content-Type: application/x-www-form-urlencoded`.
- Official callback normalizer converts `is_escrow`, integer fields, and `additional_info`, sorts keys, escapes `/`, then HMAC-SHA256s the JSON using merchant VA.
- `status=berhasil` and `status_code=1` are success indicators.
- Check-transaction response used by sandbox returns `PaidStatus=paid`, `StatusDesc=Escrow`, `SubTotal`, `Amount`, `TransactionId`, and `Status=7`.
- `Escrow` is provider settlement presentation; it is not the Aircon domain status. Aircon maps confirmed paid provider state to `PAID`.

## Aircon implementation map

| File | Responsibility | State |
|---|---|---|
| `src/lib/billing/ipaymu-client.ts` | request signature, redirect request, check transaction | Implemented |
| `src/lib/billing/ipaymu-logic.ts` | pure status mapping | Implemented |
| `src/app/api/billing/ipaymu-webhook/route.ts` | callback parsing, signature validation, domain dispatch | Implemented |
| `src/lib/services/subscription-service.ts` | Payment persistence and idempotent business effects | Implemented |
| `src/app/app/langganan/actions.ts` | start/preview/resume provider dispatch; OWNER-only recovery for SUSPENDED, CANCELLED denied | Implemented |
| `src/app/app/langganan/plan-cards.tsx` | hosted redirect UI | Implemented |
| `src/app/app/langganan/resume-pay-button.tsx` | hosted redirect resume UI | Implemented |
| `src/lib/services/reconcile-service.ts` | iPaymu provider pull reconciliation | Implemented for iPaymu sandbox |
| `src/lib/services/dunning-service.ts` | overdue tenant lifecycle and reminders | Existing, gateway-neutral |
| `src/app/api/cron/dunning/route.ts` | dunning cron entrypoint | Existing |
| `src/app/api/cron/reconcile/route.ts` | payment reconcile cron entrypoint | Gateway-dispatched |

## Dunning SSOT

Dunning is separate from customer service reminders. It acts on tenant `nextDueDate`:

- within grace: `PAST_DUE`, tenant remains usable;
- after `graceDaysBeforeSuspend`: `SUSPENDED`, data retained;
- after `daysBeforeDelete`: marked for deletion;
- purge requires the configured purge grace period and a separate run;
- payment before purge returns tenant to `ACTIVE` and cancels deletion.

All dunning timing, templates, tax, and reminder settings are configurable through `BillingPolicy`; no payment provider status may bypass the domain rules. A confirmed `PAID` event enters `activateSubscription`, which resets the overdue lifecycle.

## Inactivity sweeper (khusus tenant gratis/telantar)

Terpisah dari dunning (yang berbasis telat bayar). Kandidat = tenant dengan
`nextDueDate IS NULL` + `markedForDeletionAt IS NULL` + status TRIAL/ACTIVE
(`inactivity-sweeper-service.ts`). Alur: R1 hari tanpa aktivitas → reminder #1;
R2 → reminder #2 (peringatan hapus); D → hapus permanen (reuse `purgeTenantData`);
kekecualian: pernah bayar / ≥N pelanggan / ≥N pekerjaan.

Nilai `BillingPolicy` produksi per 2026-10-08: `inactivitySweepEnabled=false`,
`inactivityDryRun=true`, R1=30, R2=45, D=52, minCustomers=5, minJobs=3,
exemptPaid=true. Karena master switch mati, journal cron VPS tiap hari mencatat
`scanned=0` — sweeper belum pernah mengeksekusi penghapusan.

Cron `aircon-dunning.timer` @01:00 WIB menjalankan, urut: `runDunningCycle` →
`purgeMarkedTenants` → `runInactivitySweep` → flush WA → platform notify — dalam
SATU try/catch di `api/cron/dunning/route.ts`.

## Purge safety & completeness (`purgeTenantData`)

Satu transaksi; anak→tenant; `tenant.delete` TERAKHIR. Cakupan diverifikasi
terhadap `pg_constraint` produksi (2026-10-08):
- 19 anak FK ke Tenant semuanya tercakup (CASCADE ikut terhapus; RESTRICT dihapus dulu).
- 37 tabel berkolom `tenantId` semuanya tercakup; **satu-satunya pengecualian:
  `CommissionLedger`** — buku besar komisi APPEND-ONLY (koreksi = baris reversal).
- Tabel kritis yang dahulu terlewat: `TenantAttribution`, `CouponRedemption`,
  `JobPhoto` (ketiganya RESTRICT → `tenant.delete` pasti ditolak → rollback total).
- Kelengkapan DITES OTOMATIS: `tests/purge-completeness.test.ts` mem-parse
  `schema.prisma` dan menggagalkan bila ada model `tenantId` baru terlewat;
  memeriksa `tenant.delete` terakhir & urutan JobPhoto/Telemetry-Device.
- Urutan FK diaudit otomatis terhadap 43 FK produksi: nol pelanggaran
  (hanya RESTRICT/NO ACTION butuh urutan; CASCADE/SET NULL tidak menahan).
- Isolasi kegagalan: `purgeMarkedTenants` membungkus tiap tenant try/catch →
  1 tenant gagal TIDAK menggugurkan flush WA & platform notify
  (`tests/purge-isolation.test.ts`).
- Bukti empiris (Postgres isolasi `/tmp`, BUKAN produksi): urutan lama DITOLAK
  FK `JobPhoto_jobId_fkey`; urutan baru sukses; rollback mengembalikan semua baris.

Refund policy: `src/app/refund/page.tsx` — publik dan dirujuk dari Ketentuan, footer, dan Kontak.
Kontak publik: `src/app/kontak/page.tsx` — alamat, telepon, email, jam kerja.

## Verified evidence
- Live callback: iPaymu sandbox callback returned HTTP 200 `{"ok":true}`.
- Live reconcile: protected `/api/cron/reconcile` returned `checkedSubscriptions=13`, `settled=3`.
- Live database audit after reconcile: four Jaya Mandiri sandbox payments had `status=PAID`; genuinely unpaid/older records remained pending/expired according to their local history.
- Latest deploy: VPS service active; `/` and `/login` HTTP 200.

## Verified live evidence — PT Ase Dwimitra Mandiri, periode tagihan 8 November 2026
Tanggal verifikasi: **2026-11-08** (Minggu). Sumber: probe read-only DB produksi +
journal `aircon-dunning.service` di VPS + kode. PT Ase = **satu-satunya tenant asli
berbayar** (Jaya Mandiri & tenant lain = demo/seed).

FAKTA YANG DIBUKTI
- Tagihan PT Ase: `nextDueDate` = **2026-11-08 04:29 WIB** (DB: 2026-11-07 21:29 UTC),
  nominal Rp149.000 (Professional), periode berjalan 7 Okt – 7 Nov 2026.
- Pembayaran terakhir: 7 Okt 2026 21:29 UTC, `PAID`, iPaymu trx `37876902`.
  **Belum ada pembayaran baru** per 8 Nov → periode baru belum diaktifkan.
- Status tenant & subscription per 8 Nov: **ACTIVE**. `markedForDeletionAt` null,
  `suspendedAt` null, `lastDunningReminderAt` **null** (belum pernah ada WA dunning).
- **Tidak ada WA platform untuk tagihan.** `subscription_due` tercatat sebagai
  **EMAIL** saja (keputusan G5, 28 Okt 2026), penerima = e-mail OWNER tenant.
  `MessageLog` PT Ase: **0** baris dunning (`tenant_dunning_*`) sepanjang masa langganan.
- Yang terkirim ke PT Ase (WA, dari sesi tenant): `invoice_wa` (READ_CONFIRMED +
  DELIVERED, 7 Nov), `SECURITY_NEW_LOGIN` (SENT, 7 Nov), `BOOKING_CONFIRM` (4 Nov).
  Kesimpulan: **jalur WA tenant sehat** — yang tidak ada adalah WA *tagihan*.

BUKTI KRONOLOGI (cron harian `aircon-dunning.timer` 01:00 WIB → `/api/cron/dunning`)
| Cron (WIB) | `dunning.checked` | `platformNotify` | `platformDispatch` | Efek ke PT Ase |
|---|---|---|---|---|
| 7 Nov 01:00 | 0 | due:1, overdue:0 | sent:1 | email "jatuh tempo 8 November 2026" |
| 8 Nov 01:00 | 0 | due:1, overdue:0 | sent:1 | email "jatuh tempo 8 November 2026" |

- Email `subscription_due` terkirim **4× berturut-turut** (cron 5, 6, 7, 8 Nov 01:00 WIB),
  semua `SENT` ke e-mail owner. Itu memang perilaku yang dirancang: jatuh tempo
  dihitung dalam **hari kalender zona tenant** (`dayDifferenceInZone`), dan
  `daysToDue ≤ 3` ⇒ hari ke-3, ke-2, ke-1, dan ke-0 sama-sama_triggered.
- `dunning.checked = 0` pada 7 & 8 Nov karena filter `nextDueDate < now` belum
  terpenuhi saat cron 01:00 berjalan — jatuh tempo PT Ase pukul **04:29 WIB**,
  yaitu **setelah** cron. PT Ase belum dianggap telat saat cron pertama.

KALENDER LANGSUNG (asumsi PT Ase tidak membayar tepat waktu)
| Tanggal (WIB) | Hari telat | Yang terjadi jika belum bayar |
|---|---|---|
| 9 Nov 01:00 | 1 | status → **PAST_DUE** (masih bisa login & operar) |
| 11 Nov 01:00 | 3 | **WA dunning** ke owner (milestone "3") + email `subscription_overdue` |
| 15 Nov 01:00 | 7 | WA dunning (milestone "7") — masih `PAST_DUE`, masih bisa login |
| 16 Nov 01:00 | 8 | **SUSPENDED** (`late > graceDaysBeforeSuspend=7`) → akses operasional diblokir |
| 22 Nov / 8 Des | 14 / 30 | WA dunning (milestone "14" / "30") |
| 16 Des 01:00 | 38 | ditandai hapus (`late > daysBeforeDelete=37`) → purge 17 Des |

TIGA CATATAN PENTING UNTUK OPERATOR
1. **Milestone "0" praktis tak pernah terkirim lewat dunning WA.** `runDunningCycle`
   hanya memproses tenant dengan `nextDueDate < now`; jatuh tempo PT Ase 04:29 WIB,
   sedangkan cron berjalan 01:00 WIB → saat cron pertama berjalan tenant belum
   telat → yang terpicu adalah late=1, bukan late=0. Hari ke-0 tetap tercakup oleh
   email `subscription_due`, jadi tak ada pesan yang hilang — tapi jangan
   mengharapkan WA pada hari jatuh tempo.
2. **Arahkan "login gagal" ke pembayaran dengan benar.** Tenant **tidak** langsung
   diblokir di hari jatuh tempo. Blokir terjadi saat **SUSPENDED** (16 Nov untuk
   PT Ase). Setelah itu: `getServerContext()` menolak (operasional tertutup),
   tetapi `/app/langganan` tetap terbuka untuk OWNER (recovery), dan halaman login
   menampilkan tombol "Buka Halaman Langganan" (`?error=suspended`). `CANCELLED`
   (beda: keputusan admin) justru **tidak** bisa dibayar — hanya arah ke Kontak.
3. **Tidak ada WA admin platform untuk tagihan, dan itu disengaja (G5).**
   `Tenant.phone` PT Ase = `Tenant.waVerifiedPhone` (nomor owner yang sama), jadi
   WA platform + WA dunning akan mendarat di nomor yang sama. Karena itu tagihan
   ke owner = **email**, dan WA hanya dipakai untuk pesan **tenant → pelanggan**.

PITFALL PEMBACAAN TIMESTAMP (menyebabkan kesimpulan salah)
- Kolom `createdAt`/`sentAt`/`at` adalah **`timestamp without time zone`**, dan
  nilainya diisi sebagai **UTC** (server DB `TimeZone = UTC`).
- Driver `pg` membacanya sebagai **waktu lokal proses** (WIB) lalu mengonversi
  ke UTC → hasil di Node **tampak 7 jam mundur**. Contoh: baris PlatformNotification
  yang sebenarnya dikirim **8 Nov 01:00 WIB** terbaca `2026-11-07T11:00:11Z`.
- Verifikasi silang yang benar: bandingkan dengan `journalctl -u aircon-dunning.service`
  (WIB) atau baca kolom sebagai teks (`"createdAt"::text`) lalu tambah 7 jam.
- Pola yang sama berlaku untuk `MessageLog.at` dan `Tenant.nextDueDate`.

## Remaining gates

- [ ] Run full duplicate callback test and prove no duplicate side effects.
- [ ] Run official pending/failed/expired sandbox simulations and record evidence.
- [ ] Verify responsive hosted checkout on representative mobile devices.
- [ ] Complete iPaymu merchant verification.
- [ ] Obtain production VA/API key.
- [ ] Validate production domain/IP and callback.
- [ ] Controlled production smoke test.
| - [ ] Stabilization period and owner approval for production activation.

## Change ledger

| Date | Files/area | Evidence | Status |
|---|---|---|---|
| 2026-10-08 | `dunning-service.ts` purgeTenantData + purgeMarkedTenants; tests kelengkapan & isolasi; SSOT | tsc 0, lint 0, 673 test (72 file) lulus; audit 43 FK produksi 0 pelanggaran; uji Postgres isolasi: kode lama DITOLAK FK `JobPhoto_jobId_fkey`, kode baru sukses + rollback utuh | T3 code+docs siap deploy; sweeper tetap OFF sampai aktivasi (K4) |
| 2026-09-18 | iPaymu-only adapter, callback, reconcile, active payment schema/data | DB audit: 5 Payment records; latest pending and 4 paid redirects use iPaymu sandbox | Active migration complete; production gate pending |
| 2026-09-15 | Public refund/contact pages, terms/footer links | tsc + test + lint + build passed; deploy pending | Ready to deploy |

## Stop conditions

Never infer provider state from the dashboard label alone. If callback/check-transaction fields differ from official docs, capture the real payload, update the provider spec, add a regression test, and only then modify the adapter. Never activate production credentials before merchant verification.
