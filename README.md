# friday-setup

Setup Friday/Crew + Herdr yang bisa dipasang di PC lain. Isinya: perintah `friday` dan `crew`, mod Crew HQ untuk Herdr, layout, tema, tombol, instruksi global Claude Code, dan skills.

> **Windows belum pernah diuji di PC sungguhan.** Kode Windows hanya diuji dengan simulasi di Mac, dan `install.ps1` belum pernah dijalankan. Setelah memasang, ikuti [WINDOWS-TEST.md](WINDOWS-TEST.md).

## Windows (x86_64)

1. Pasang program berikut di PowerShell. Lewati yang sudah ada.

   ```powershell
   winget install Python.Python.3.13
   winget install Git.Git
   winget install GitHub.cli
   powershell -c "irm https://claude.ai/install.ps1 | iex"
   powershell -c "irm https://antigravity.google/cli/install.ps1 | iex"
   powershell -c "irm https://releases.herdr.dev/app/install.ps1 | iex"
   powershell -c "irm https://raw.githubusercontent.com/runkids/skillshare/main/install.ps1 | iex"
   ```

   Git wajib. Beberapa mod Herdr memakai `sh` dari Git for Windows.

2. Unduh `usagebar-windows-amd64.exe` dari [rilis herdr-agent-usage](https://github.com/senna-lang/herdr-agent-usage/releases), lalu simpan sebagai `%USERPROFILE%\.local\bin\usagebar.exe`.

3. Buka Herdr sekali, lalu tutup. Herdr membuat file bawaannya di `%USERPROFILE%\.config\herdr-app`.

4. Buka terminal baru di folder repo ini. Lihat dulu apa yang akan berubah, lalu pasang:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1 --dry-run
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```

5. Tutup dan buka lagi terminal dan Herdr supaya PATH baru terbaca. Lanjut ke [Login ulang](#login-ulang).

Installer juga membuat tugas "Crew GitHub Sync" di Task Scheduler (tiap 5 menit, tanpa admin), menambah `~\.local\bin` ke PATH user, dan menambah folder `sh` milik Git bila `sh` belum ditemukan. Variabel `USAGEBAR_DISABLE_BROWSER_COOKIES=1` diset supaya usagebar tidak membaca cookie browser. Opsi: `--no-service` (tanpa tugas sync) dan `--no-path` (PATH dan variabel tidak diubah).

## macOS

1. Pasang Python 3.9+, git, gh, [Claude Code](https://code.claude.com/docs/en/setup), [Antigravity CLI](https://antigravity.google/docs/cli/install), [Herdr](https://herdr.dev/download/), dan [skillshare](https://github.com/runkids/skillshare#installation). Simpan [usagebar](https://github.com/senna-lang/herdr-agent-usage/releases) sebagai `~/.local/bin/usagebar`.
2. Buka Herdr sekali, lalu tutup.
3. Jalankan:

   ```sh
   ./install.sh --dry-run
   ./install.sh
   ```

Sync GitHub berjalan lewat launchd (`com.crew.sync`).

## Login ulang

```sh
claude        # ikuti login di browser
agy           # login akun Google
gh auth login
skillshare sync
```

Lalu buka Herdr dan pilih layout **coordinator** (`Ctrl+Shift+L` di Windows, `Cmd+Shift+L` di macOS). Jalankan `friday` untuk mulai. Jira dan Slack perlu dihubungkan lagi dari halaman Settings di Crew HQ.

## Yang tidak ikut

- Papan kartu dan riwayat (`crew.db`), catatan `context`, `tasks`, `reviews`, dan log.
- Token, login, dan `~/.claude/settings.json` milik Mac lama.
- Daftar proyek. Tambahkan lagi dengan `crew project add <folder>`.
- Mod bawaan Herdr. Herdr memasangnya sendiri.

## Yang terjadi pada file lama

Installer boleh dijalankan berulang kali.

- File yang diganti disalin dulu ke `~/.config/crew/backup/install-<waktu>/`.
- `crew.db` tidak pernah disentuh.
- `config.json` dan `prices.json` milik crew, config usagebar, dan config skillshare dipertahankan bila sudah ada.
- `~/.claude/settings.json`: hanya `statusLine` yang diganti.
- `~/.claude/CLAUDE.md`: isi milikmu tetap di atas, instruksi Friday ditambahkan di bawahnya.
- `keys.json` dan `settings.json` Herdr hanya ditambah. Pilihan yang sudah ada menang.
- `coordinator.json` yang sudah ada hanya ditambah blok Crew HQ. Bila strukturnya berbeda, file itu dibiarkan dan layout repo ini dipasang sebagai `friday`.

## Memperbarui

Ambil versi baru repo ini, lalu jalankan installer lagi.

Arahnya satu: dari repo ke PC. Perubahan langsung di `~/.config/crew` tidak otomatis masuk ke repo, dan akan ditimpa (setelah dicadangkan) saat installer dijalankan lagi.

## Batasan di Windows

Sudah dipastikan dari dokumentasi atau kode sumber:

- Aplikasi Herdr untuk Windows hanya ada untuk x86_64. Foldernya `~\.config\herdr-app`, sama seperti di macOS.
- Mod menjalankan program langsung, tanpa shell. Karena itu Crew HQ memanggil `python.exe` dengan path dari `~\.config\crew\host.json`. Kalau Python dipindah atau diperbarui ke versi lain, jalankan installer lagi.
- Tombol `cmd` berarti tombol Windows. Beberapa pintasan layout bentrok dengan Windows, jadi pakai versi `Ctrl+Alt`. Tombol global Windows bawaan Herdr tidak diubah.

Batasan lain:

- Pakai Herdr dengan "This computer" biasa. Bila diarahkan ke WSL, Herdr menjalankan perintah mod di dalam WSL dan Crew HQ tidak akan jalan.
- Stop di Run Manager mengirim Ctrl+C, lalu menghentikan paksa proses yang tersisa. Proses yang sudah lepas dari induknya tidak bisa dilacak seperti di macOS.
- Lewat `crew.cmd` (cmd atau PowerShell), argumen tidak bisa berisi baris baru dan tanda `%` bisa berubah. Di Git Bash tidak ada batasan ini.
- `test/imitate.py` milik Crew HQ hanya untuk macOS.

Masih asumsi sampai diuji: perilaku `hc run` dan `hc keys` dengan perintah crew, jadwal Task Scheduler, penguncian file, dan mod `t3-*` dengan `sh` dari Git.

## Uji

```sh
python3 -m unittest discover -s tests
cd crew/lib && python3 -m unittest crewhq.test_runner        # memakai Herdr core sungguhan
cd crew/herdr-mod/crew-hq && node --test test/approvals.test.mjs test/host.test.mjs
```

## Lisensi pihak ketiga

Mod `t3-*` (Apache-2.0), mod skillshare (MIT), halaman Usage (MIT), dan sebagian besar skills berasal dari proyek lain. Daftar lengkap asal dan lisensinya ada di [licenses/README.md](licenses/README.md).
