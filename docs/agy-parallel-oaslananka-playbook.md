# Panduan Sidecar Multi-Agent + `oaslananka` (`easyeda-mcp-pro` Full)

Arsitektur ini dirancang agar **4+ agen di AGY CLI bisa bekerja 100% paralel** tanpa saling menunggu di bridge serial `oaslananka`, sekaligus menutup 4 celah `oaslananka v1.30.2`:

1. **Snapshot 1× (3 detik) → Lepas Bridge:**
   - Ambil data komponen/track/BOM/PnP dari `oaslananka` (atau parse CSV hasil export lewat `sidecar_parse_jlcpcb_csvs`) menjadi `board_snapshot.json`.
2. **Audit + Kerja Paralel 100% di Luar Bridge:**
   - `sidecar_audit_snapshot` memeriksa stok LCSC live (dengan header BOM toleran + fail-closed `BOM_HEADER_UNMAPPED`), ketidakcocokan nilai skematik vs MPN (mis. `3.3 Ω` vs `SQM10WS5RJB2` `5.0 Ω`), **pad-pair overlap & luas irisan paste aperture termasuk sesama net (`PCB_PAD_OVERLAP` / `PCB_PAD_GAP_TIGHT`)**, **silkscreen GTO/GBO off-board mirror-aware (`PCB_SILK_OFF_BOARD` + `silkOverhangAllow`)**, tabrakan courtyard, siku `90°`, lebar trace `0.5 oz` inner layer, jarak decoupling cap (`> 160 mil`), via-in-pad, keepout lateral antena `250 mil`, serta fiducial/M3/test point.
   - Jalankan `workflows/parallel_pcb_audit_patch.py` via `run_workflow`: 3 agen spesialis (`BOM_Protection_Agent`, `RF_EMC_Placement_Agent`, `Routing_DFM_Agent`) menghasilkan `PatchPlan` secara paralel.
   - `sidecar_merge_and_simulate_patches` mendeteksi konflik antar-agen, menyimulasikan hasil di RAM, dan mengompilasi antrean tool `oaslananka`.
3. **Batch PCB + Post-Batch Hooks + Teardrop Cleanup + Disk Verifier:**
   - Gunakan `ee_batch_pcb_ops` dengan `onSuccess: ["rebuild_pours", "save"]` (op `save`/`rebuild_pours` di dalam `ops[]` otomatis diangkat ke post-batch hook di luar cakupan rollback, dan `list_teardrops`/`delete_teardrops` membersihkan teardrop yatim dengan rollback LIFO).
   - Catat tiap langkah via `sidecar_journal_manage` (aman di-resume kalau bridge putus di tengah jalan).
   - Terakhir, jalankan `sidecar_verify_disk_artifacts` pada file `.epro` dan folder export JLCPCB (memastikan 4-layer Gerber ZIP berisi `GTL/G1/G2/GBL/GTS/GBS/GKO/DRL` dan BOM/CPL non-kosong di disk).
