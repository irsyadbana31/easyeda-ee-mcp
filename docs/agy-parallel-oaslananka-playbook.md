# Panduan Sidecar Multi-Agent + `oaslananka` (`easyeda-mcp-pro` Full)

Arsitektur ini dirancang agar **4+ agen di AGY CLI bisa bekerja 100% paralel** tanpa saling menunggu di bridge serial `oaslananka`, sekaligus menutup celah `oaslananka v1.30.2` pada **PCB** maupun **Skematik** di EasyEDA Pro `4.1.128`.

## 1. Pembagian Tugas Tool (`easyeda-ee-mcp` vs `oaslananka v1.30.2`)

- **Refactor / Batch Skematik → WAJIB `ee_batch_sch_ops` + `ee_read_live_schematic` (port `8765`):**
  - Mengeksekusi hingga 1.000 operasi skematik (`delete_primitives`, `move_component` termasuk move+rotate sekaligus, `add_wire` tanpa false-positive crossing block, `add_netflag`, `add_netport`, `add_rectangle`, `add_text`, `add_junction`, `add_noconnect`, `erc`) dalam **1 transaksi atomik (~3–5 detik)** dengan **LIFO rollback otomatis** dan `isError: true` yang konsisten.
  - `ee_read_live_schematic` memisahkan `componentType` (`part` / `sheet` / `netflag` / `netport`), membaca `rectangles`, dan menyertakan `primitiveId` di semua koleksi (bebas dari blokir read-only allowlist `easyeda_api_read`).
  - **Hindari wrapper skematik `easyeda-mcp-pro` v1.30.2 untuk refactor massal** karena memiliki 4 jebakan terukur pada `4.1.128`:
    1. Mengembalikan `{success: false}` dengan MCP `isError: false` (rawan silent no-op yang menimpa layout lama).
    2. `easyeda_schematic_delete_primitive` menolak standalone delete (`UNSUPPORTED_RUNTIME`).
    3. `easyeda_schematic_modify_primitive` menolak move+rotate sekaligus (`Unsafe orient`).
    4. `easyeda_schematic_add_wire` menolak orthogonal cross-net crossing secara false-positive.
  - Catatan `sch_PrimitiveText.delete` di `4.1.128`: `ee_batch_sch_ops` mem-probe `delete_primitives(kind="text")` dengan readback verification; bila runtime `4.1.128` menolak menghapusnya, error jujur `TEXT_DELETE_UNSUPPORTED_RUNTIME` dikembalikan beserta daftar `{primitiveId, text, x, y}` untuk penghapusan manual GUI.
- **Port `:49620` (`mcp-lock-proxy.mjs`) & Multi-Session:**
  - `easyeda-mcp-pro` memakai `mcp-lock-proxy.mjs` sehingga banyak sesi stdio read-only dapat berjalan bersamaan di `:49620`, namun operasi write tetap serial. Untuk operasi write massal, gunakan `ee_batch_sch_ops` / `ee_batch_pcb_ops` via `.eext` (`:8765`).

## 2. Alur PCB Paralel (0-Lock Sidecar)

1. **Snapshot 1× (3 detik) → Lepas Bridge:**
   - Ambil data komponen/track/BOM/PnP dari `oaslananka` (atau parse CSV hasil export lewat `sidecar_parse_jlcpcb_csvs`) menjadi `board_snapshot.json`.
2. **Audit + Kerja Paralel 100% di Luar Bridge:**
   - `sidecar_audit_snapshot` memeriksa stok LCSC live (dengan header BOM toleran + fail-closed `BOM_HEADER_UNMAPPED`), ketidakcocokan nilai skematik vs MPN, **pad-pair overlap & luas irisan paste aperture termasuk sesama net (`PCB_PAD_OVERLAP` / `PCB_PAD_GAP_TIGHT`)**, **silkscreen GTO/GBO off-board mirror-aware (`PCB_SILK_OFF_BOARD` + `silkOverhangAllow`)** dengan `enrichFromLiveBridge: true`, courtyard, siku `90°`, lebar trace `0.5 oz` inner layer, jarak decoupling cap (`> 160 mil`), via-in-pad, keepout lateral antena `250 mil`, serta fiducial/M3/test point.
   - Jalankan `workflows/parallel_pcb_audit_patch.py` via `run_workflow`: 3 agen spesialis (`BOM_Protection_Agent`, `RF_EMC_Placement_Agent`, `Routing_DFM_Agent`) menghasilkan `PatchPlan` secara paralel.
   - `sidecar_merge_and_simulate_patches` mendeteksi konflik antar-agen, menyimulasikan hasil di RAM, dan mengompilasi antrean tool `oaslananka`.
3. **Batch PCB + Post-Batch Hooks + Teardrop Cleanup + Disk Verifier:**
   - Gunakan `ee_batch_pcb_ops` dengan `onSuccess: ["rebuild_pours", "save"]` (op `save`/`rebuild_pours` di dalam `ops[]` otomatis diangkat ke post-batch hook di luar cakupan rollback, dan `list_teardrops`/`delete_teardrops` membersihkan teardrop yatim dengan rollback LIFO).
   - Catat tiap langkah via `sidecar_journal_manage` (aman di-resume kalau bridge putus di tengah jalan).
   - Terakhir, jalankan `sidecar_verify_disk_artifacts` pada file `.epro` dan folder export JLCPCB (memastikan 4-layer Gerber ZIP berisi `GTL/G1/G2/GBL/GTS/GBS/GKO/DRL` dan BOM/CPL non-kosong di disk).

## 3. Fakta Operasional EasyEDA Pro `4.1.128` di AGY Box

- **Project Close / Discard TIDAK Revert Skematik:**
  - `easyeda_project_close(mode="refuse_if_dirty")` selalu gagal (`dirty_state_unavailable`), `mode="save"` gagal (`schematic_persistence_unverified`), dan `mode="discard"` **tidak membatalkan edit skematik di memori** (edit tetap bertahan saat dibuka ulang).
  - Selalu andalkan **LIFO rollback `ee_batch_sch_ops`** dan simpan snapshot sebelum refactor.
- **Export Netlist (`easyeda_export_netlist`):**
  - Parameter `filePath` di luar `~/.easyeda-mcp-pro/artifacts/` ditolak (`"File path must be inside the artifact directory."`). Kosongkan `filePath` lalu salin file `.asc` dari direktori artifacts, kemudian verifikasi paritas topologi dengan `ee_audit_live_schematic(baselineNetlist, candidateNetlist)`.
- **Verifikasi GUI Save (`Ctrl+S` pada `DISPLAY=:99`):**
  - EasyEDA Pro membuka dua jendela: `EasyEDA Pro` (Start Page) dan `<Project Name> | JLCEDA Pro - V4.1.128` (editor aktif).
  - **Jangan** gunakan `xdotool search --name "EasyEDA"` (akan memfokuskan Start Page). Gunakan `wmctrl -lG` mencocokkan `JLCEDA Pro` atau nama proyek, lalu `wmctrl -i -a <winId>` sebelum mengirim `Ctrl+S`.
