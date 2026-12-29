# Daftar uji di PC Windows

Kerjakan berurutan. Kalau ada yang gagal, salin pesan errornya dan catat nomornya.

## Pasang

- [ ] 1. `powershell -ExecutionPolicy Bypass -File .\install.ps1 --dry-run` selesai tanpa error dan tidak membuat `%USERPROFILE%\.config\crew`.
- [ ] 2. Tanpa `--dry-run`: selesai, dan semua program di bagian "Programs" tertulis `found`.
- [ ] 3. Jalankan sekali lagi: tertulis `0 changed`.
- [ ] 4. Buka terminal baru. `where.exe crew` menunjukkan `...\.local\bin\crew.cmd`.

## Perintah crew

- [ ] 5. `crew board` di PowerShell: garis dan huruf tampil benar, bukan `?` atau kotak.
- [ ] 6. `crew board` di Git Bash: hasilnya sama.
- [ ] 7. `crew project add C:\path\ke\proyek`, lalu `crew board` di folder itu: proyek muncul sekali saja, tidak dobel.
- [ ] 8. `crew hq`: tampil, tombol merespons, `q` keluar. Ulangi, keluar dengan Ctrl+C.
- [ ] 9. `crew usage`: sisa kuota Claude dan Gemini muncul.

## Sync

- [ ] 10. `schtasks /Run /TN "Crew GitHub Sync"`: **tidak ada jendela hitam yang muncul**, dan `%USERPROFILE%\.config\crew\logs\sync.err` kosong.
- [ ] 11. Setelah 10 menit, `schtasks /Query /TN "Crew GitHub Sync" /V /FO LIST`: "Last Result" 0 dan waktunya baru.
- [ ] 12. Ubah interval ke 10 menit di Settings Crew HQ: jadwal tugas ikut berubah.

## Herdr

- [ ] 13. Tutup dan buka Herdr, pilih layout **coordinator**. Tidak ada blok yang error.
- [ ] 14. Tombol Crew HQ di baris tab membuka panel. Papan, Agents, dan Usage terisi.
- [ ] 15. Buat kartu dengan judul berisi `%`, `&`, dan tanda kutip: judul tersimpan persis.
- [ ] 16. "Open PR" membuka browser. "Edit CREW.md" di Settings membuka Notepad.
- [ ] 17. Panel file `t3-files` menampilkan isi folder (memakai `sh` dari Git).
- [ ] 18. `Ctrl+Alt+C` membuka tab baru di layout coordinator.

## Friday dan worker

- [ ] 19. `friday` membuka Claude Code sebagai Friday. Setelah keluar, terminal kembali normal.
- [ ] 20. Status line Claude Code menampilkan biaya dan kuota.
- [ ] 21. Minta Friday menjalankan satu worker kecil di proyek uji. Worker muncul di Herdr dan `crew report` memindahkan kartunya ke review.
- [ ] 22. Saat worker meminta izin, popup Approvals menampilkan layarnya dan tombol Approve bekerja.
- [ ] 23. Hentikan worker dari Crew HQ: prosesnya hilang dari Task Manager.

## Run Manager

- [ ] 24. Di proyek Node: Start `npm run dev`, port muncul, link terbuka.
- [ ] 25. Stop: port bebas lagi (`netstat -ano | findstr :5173` kosong; ganti dengan port proyekmu) dan tidak ada `node.exe` sisa.
- [ ] 26. Bila memakai Docker Desktop: daftar container muncul. Saat Docker mati, pesannya jelas.
