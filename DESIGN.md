# ArusKas — Design System & Layout Guide

## 1. Tujuan & Pengguna Utama
Aplikasi pencatatan keuangan harian Indonesia (PWA mobile-first & dashboard desktop) untuk pekerja gajian, keluarga muda, dan pekerja lepas. Fokus pada input secepat mengetik/bicara, kesadaran saldo harian riil lintas dompet, kontrol tagihan rutin, dan catatan hutang/piutang tanpa ribet.

## 2. Token Warna & Tipografi
- **Font:** `'Plus Jakarta Sans'`, fallback sistem sans-serif; seluruh nominal/KPI wajib `font-variant-numeric: tabular-nums`.
- **Tema Terang (Warm Terracotta):**
  - Latar luar (`--app-bg`): `#efe4d9`, Latar layar (`--screen-bg`): `#f7efe8`
  - Permukaan kartu (`--card` / `--surface`): `#fffcf8`, Sekunder (`--surface2`): `#f8ede3`
  - Garis batas (`--line`): `1px solid #eadbd0`
  - Teks utama (`--ink`): `#352821`, Teks sekunder (`--muted`): `#766c67`
  - Primer Brand (`--green` / `--green2`): `#b65337` / `#93422c` (elemen aksi utama, tab aktif)
  - Semantik: Pemasukan (`--olive` / `--income`): `#3f704b`, Pengeluaran (`--expense`): `#ad4e34`, Bahaya (`--danger`): `#c2413b`, Info/Transfer: `#2d74da`
- **Tema Gelap:** Latar `#1b1715` / `#211b18`, kartu `#302620`, aksen `#db8a68`, teks `#fff5ed`.
- **Radius & Spasi:** Kartu `18px–22px`, tombol/input `12px–15px`, chip `999px`; skala spasi kelipatan `4px`/`8px`. Target sentuh minimum `44×44px`.

## 3. Pola Layout Inti
- **Mobile PWA (`< 1024px`, ~390px):**
  - Single-column scroll dengan Topbar bersih + Bottom Tab Bar (5 item di *thumb zone*, menghormati `env(safe-area-inset-bottom)`).
  - Data tampil dalam kartu/daftar ringkas, form ringkas di Bottom Sheet (`.modal .sheet`), nol *horizontal scroll*.
- **Dashboard Laptop/Desktop (`>= 1024px`, 1280px–1440px):**
  - **Sidebar kiri (`232px`)** tetap untuk navigasi + status sinkronisasi akun.
  - **Kanvas konten (`max-width: 1120px`)** tanpa bingkai ponsel palsu:
    - Beranda: Grid 2 kolom (*Hero Saldo Aman Harian + Dompet + Input Cepat* di kiri; *Pos Anggaran, Tagihan Rutin, Hutang/Piutang, Tabungan, Transaksi Terbaru* di kanan).
    - Laporan & Transaksi: Kartu KPI di atas → Grafik/Filter → Rincian kategori & daftar transaksi dengan nominal rata kanan `tabular-nums`.
