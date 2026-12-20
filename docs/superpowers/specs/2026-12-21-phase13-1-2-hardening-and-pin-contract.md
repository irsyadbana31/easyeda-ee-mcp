# Phase 13.1.2 — Datasheet `pinContract` & Hardening Spec

**Tanggal:** 2026-12-21  
**Base Commit:** `ebc2181`  
**Implementasi Lokal:** `aaed693` (18 MCP tools tetap, `.eext` zero-Zod & zero-`node:crypto`)  
**Status Push:** Belum di-push (menunggu ACC eksplisit user atas diff persis).

## 1. Tujuan & Cakupan (0 Tool Baru)

| Item | Modul Utama | Tujuan |
|---|---|---|
| **Opsi B — `pinContract`** | `packages/shared/src/pinContract.ts`, `packages/ee-verifier/src/pinContract.ts`, `ee_verify_schematic`, `ee_audit_live_schematic` | Mengunci pinout & aturan elektrik IC dari datasheet resmi ke kontrak JSON deterministik |
| **1a — Status `partial` pasca-batch** | `packages/shared/src/{pcb,sch}BatchTypes.ts`, `packages/extension/src/{pcb,sch}BatchHandler.ts` | Memisahkan "mutasi sukses" dari "hook pasca-batch belum tuntas" (`bridge-required` / `gui-required` / `failed`) |
| **1b — Pin versi EasyEDA Pro** | `packages/mcp-server/src/tools.ts` (`ee_doctor`) | Menandai jelas bila versi runtime berbeda dari `4.1.128` yang terverifikasi |
| **1c — Parity `.asc` ↔ `pads[].net` PCB** | `packages/ee-verifier/src/padsNetlistDiff.ts`, `packages/shared/src/pcbAuditTypes.ts`, `ee_audit_live_pcb` | Deteksi short/split/mismatch *net assignment* antara skematik PADS `.asc` dan pad PCB live |

## 2. Opsi B — `pinContract` (Bukan Auto-Parser PDF)

- **Batas jujur:** MCP **tidak** membaca PDF datasheet. Agent mengekstrak tabel pin-by-pin sekali dari PDF resmi → user ACC → disimpan sebagai JSON terversi (`pinContracts[]`) dengan `sourceDoc`, `verifiedBy`, dan `datasheetPage` per pin.
- **Aturan `ee_verify_schematic` (`runPinContractChecks`):**
  - `PIN_CONTRACT_UNVERIFIED_SOURCE` (`info`): `verifiedBy` kosong.
  - `PIN_CONTRACT_PART_MISSING` (`warning`): `ref` kontrak tidak ditemukan.
  - `PIN_CONTRACT_PIN_MISSING` (`error`): nomor pin kontrak tidak ada pada komponen.
  - `PIN_CONTRACT_NAME_MISMATCH` (`error`): nama pin simbol ≠ `name` / `aliases`.
  - `PIN_CONTRACT_TYPE_MISMATCH` (`warning`): `electricalType` tidak kompatibel (`io` ↔ `bidirectional`, `analog` ↔ `input/output/bidirectional/passive`).
  - `PIN_CONTRACT_NC_CONNECTED` (`error`): pin `ncOnly` terhubung ke net.
  - `PIN_CONTRACT_NET_VIOLATION` (`error`): melanggar `mustConnectNetPattern` / `forbiddenNetPattern`.
  - `PIN_CONTRACT_INVALID_REGEX` (`error`): regex kontrak tidak valid.
  - `PIN_CONTRACT_VOLTAGE_EXCEEDED` (`error`): tegangan nominal rail terdeteksi > `maxVoltageV`.
  - `PIN_CONTRACT_PULL_MISSING` (`warning`): tidak ada resistor pull-up/pull-down ke rail/GND.
  - `PIN_CONTRACT_DECOUPLING_MISSING` (`warning`): tidak ada kapasitor ke GND pada net pin power.
- **Cross-check live (`ee_audit_live_schematic`, `runLivePinContractChecks`):** mencocokkan nomor & nama pin simbol EasyEDA asli terhadap `pinContracts` (tidak menebak pull-up/decoupling karena snapshot live tidak memuat `kind` komponen). Error membalik `passed: false`.

## 3. Tambalan 1a — Status `partial` & `pendingHooks`

- Tambahan non-breaking pada `PcbBatchApplyResult` & `SchBatchApplyResult`:
  - `status?: 'ok' | 'partial' | 'failed' | 'rolled_back' | 'dry_run'`
  - `pendingHooks?: string[]` (format `"<hook>:<status>"`, mis. `"rebuild_pours:bridge-required"`, `"save:gui-required"`)
- `ok` tetap berarti `failedCount === 0` agar kompatibel dengan journal/caller lama.
- Bila `failedCount === 0` tetapi ada hook di `hookResults` yang `!hr.ok`, `status = 'partial'`.

## 4. Tambalan 1b — Pin Versi di `ee_doctor`

- `VERIFIED_EASYEDA_VERSION = '4.1.128'`.
- Tambahan field `versionCheck: { verified: '4.1.128', detected: string | null, status: 'ok' | 'mismatch' | 'unknown' }`.
- Saat `status === 'mismatch'`, `hint` menambahkan `WARNING` eksplisit agar dummy diaudit ulang sebelum menyentuh board produksi.

## 5. Tambalan 1c — Parity PADS `.asc` ↔ `pads[].net` PCB

- Parameter opsional pada `ee_audit_live_pcb`: `schematicNetlist?: string` dan `ignoreParityRefs?: string[]`.
- Menggunakan ulang `parsePadsNetlist` & `diffPadsNetlists` langsung dari `packages/ee-verifier/src/padsNetlistDiff.ts` via blok PADS sintetis dari `snapshot.pads`.
- Output `schematicPcbParity` menyertakan `unassignedPcbPads[]`, `ignoredRefs[]`, dan label jujur `note: 'pad_net_assignment_only_not_copper_continuity'` (kontinuitas tembaga fisik tetap tugas PCB DRC `unconnected`).
- Kode diagnostik: `PCB_SCH_NETLIST_SHORT`, `PCB_SCH_NETLIST_SPLIT`, `PCB_SCH_NETLIST_MISMATCH` (`error`).

## 6. Verifikasi

- `npm run build` — 0 error
- `npm run typecheck` — 0 error
- `npm test` — 19/19 file, 120/120 test PASS (`phase1312Hardening.test.ts` 4/4, `phase1312BatchStatus.test.ts` 3/3, `mcpServer.test.ts` 13/13)
- `npm run demo:verify` — `[PASS] Errors: 0, Warnings: 0, Info: 0`
- `npm run pack:eext` — standalone CJS `64,030 B` + Node VM smoke check PASS
