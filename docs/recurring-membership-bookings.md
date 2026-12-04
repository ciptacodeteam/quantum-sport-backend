# Booking rutin membership (admin)

Di Booking Lapangan, tambahkan lapangan/jam pada tanggal awal, lalu pilih Ulangi
mingguan. Pilih hari bermain dan salah satu periode:

- Ikuti rolling window: tidak memiliki tanggal berhenti; terus menambahkan sesi.
- Durasi 1–12 bulan: akhir dihitung dari tanggal awal dengan bulan kalender. Seluruh tanggal dalam rentang dibuat langsung saat checkout, termasuk di luar rolling window publik.
- Sampai tanggal tertentu: admin memilih akhir rentang (maksimal 12 bulan dari jadwal awal). Seluruh pengulangan dalam rentang dibuat langsung.

Pratinjau untuk durasi/tanggal tetap tidak dibatasi jadwal yang sudah terbit. Kalender booking biasa tetap mengikuti rolling window. Pengaturan hari/jam operasional, bulk nonaktifkan, tarif efektif, dan konflik booking tetap diperiksa. Semua lapangan harus memiliki rolling window aktif; membuat slot yang belum terbit membutuhkan konfigurasi harga/jadwal otomatis lengkap. Aturan lama tanpa metadata tersebut tetap bisa memakai slot manual yang sudah terbit. Admin meninjau dan menyetujui sesi yang dilewati.
Pratinjau hanya membaca data dan tidak menerbitkan/menahan slot. Keranjang menyimpan jadwal awal saja. Saat checkout, setiap tanggal bermain mendapat booking dan invoice tersendiri (termasuk tanggal pratinjau yang sudah ada dalam keranjang versi lama). Pengulangan tidak digabung dalam satu invoice. Konflik baru membatalkan seluruh checkout kecuali admin telah menyetujui untuk melewati sesi bentrok. Perubahan ini berlaku untuk booking baru, bukan pemecahan otomatis invoice historis. Pelanggan harus memiliki membership berbayar yang cocok
olahraga/jamnya dan masih dalam masa berlaku saat checkout awal. Tidak ada syarat
saldo mencukupi untuk booking rutin. Booking biasa mempertahankan perilaku lama.

Semua tanggal dan jam memakai Asia/Jakarta (WIB). Misalnya 19.00 WIB disimpan sebagai 12.00 UTC; slot kedua 20.00 WIB memiliki waktu potong sendiri. Setiap slot booking rutin memilih paket berbayar paling lama (tanggal pembayaran, lalu tanggal pembelian) yang sesuai olahraga/jam dan masih memiliki kuota, kemudian memotong kuotanya ketika jam mulai tiba,
bukan ketika checkout. Satu jam lapangan = satu sesi. Scheduler berjalan setiap
menit sehingga pemotongan terjadi pada pemeriksaan pertama sejak jam mulai.
Akses daftar slot juga menjalankan proses ini. Ledger unik per detail booking
mencegah pemotongan ganda ketika worker berjalan bersamaan atau mengulang proses.
Saldo dapat menjadi negatif. Membership yang telah melewati akhir masa berlaku
atau memiliki saldo nol/minus tidak menghentikan aturan yang sudah aktif.
Pembelian paket baru tidak langsung mengganti paket rutin selama kuota paket lama masih tersedia. Setelah kuota lama habis, sesi berikutnya memakai paket baru yang aktif dan sesuai olahraga/jam. Jika seluruh kuota habis, pemotongan tetap dapat menjadi minus pada paket sumber aturan. Setelah pembelian paket baru pada olahraga yang sama berhasil dibayar, saldo minus dipindahkan ke paket baru.
Riwayat pemakaian lama tetap tersimpan. Lihat membership-renewal.md.

Saat rolling maju, setiap tanggal baru mendapat booking tersendiri dengan invoice
nol karena ditanggung membership. Saldo tetap belum dipotong sebelum slot mulai.
Add-on tidak diulang dan tidak ada penagihan uang otomatis. Membership yang
ditangguhkan atau lapangan/cabang nonaktif menghentikan sementara penambahan
jadwal. Jika satu slot sesi bentrok, seluruh sesi dilewati dan alasan tercatat;
sistem tidak merebut slot atau mengulang sesi yang sengaja dibatalkan.

Admin dapat membuka Kelola booking rutin membership untuk melihat aturan dan
sesi yang dilewati, serta memilih **Hentikan perpanjangan**. Aksi ini menghentikan
penambahan jadwal dan membatalkan booking CONFIRMED yang seluruh slot lapangannya
belum dimulai (WIB), termasuk layanan tambahan, invoice, dan payment-nya. Slot
dilepas selama tidak ditutup atau dipakai booking lain. Sesi yang sudah dimulai
tetap berlaku. Tidak ada fitur jeda/lanjutkan; penghentian bersifat permanen.
Aturan durasi tetap yang seluruh jadwalnya sudah dibuat juga dapat dihentikan.
Pembatalan dan status aturan disimpan dalam satu transaksi dengan urutan lock
wallet → aturan → booking, sama dengan scheduler dan potongan kuota. Booking
historis yang menggabungkan beberapa sesi/aturan perlu dipisahkan terlebih dahulu;
seluruh proses ditolak agar sesi lain tidak ikut dibatalkan.
Endpoint `PUT /bookings/recurring/:id/stop` hanya untuk ADMIN/SUPER_ADMIN pada
cabang aktif. Aturan yang sudah dihentikan tidak diubah otomatis saat deploy;
pemanggilan ulang endpoint stop membatalkan sisa booking yang belum dimulai.
Perubahan ini tidak memerlukan migrasi database tambahan.
Pembatalan sebelum jam mulai tidak mengurangi kuota; pembatalan admin setelah
pemotongan mengikuti mekanisme pengembalian kuota yang sudah ada.

Saldo minus ditampilkan di Kelola Pemesanan → Tunggakan Value Pack, termasuk paket yang sudah kedaluwarsa. Invoice sesi membership tetap Rp0; pengulangan tidak menagih uang otomatis.

## Penerapan

Pembaruan rentang mingguan dan invoice terpisah tidak memerlukan migrasi tambahan; memakai tabel recurring/ledger yang sama. Deploy frontend, backend, dan scheduler versi baru bersama.

Sebelum memulai backend/worker versi baru, jalankan pada database tujuan:

```sh
bun run db:rolling-booking-window
bun run db:recurring-bookings
bun run db:membership-renewal
bun run db:multi-membership-checkout
bun run db:generate
```

SQL menambahkan tabel tanpa menghapus data. Pada Docker dev, setiap service
memiliki volume node_modules terpisah; jalankan db:generate di app, scheduler-worker,
dan email-worker, lalu restart service tersebut. Database lokal sudah diperbarui.
Production harus menerapkan SQL yang sama dan membangun image dengan client baru.

## Verifikasi

```sh
bun run typecheck
bun run test
RUN_RECURRING_DB_TESTS=1 node --import dotenv/config node_modules/vitest/vitest.mjs run src/services/recurring-booking.integration.test.ts
```

Tes database memakai fixture berawalan recurring-test- dan membersihkannya.
Jalankan hanya pada database pengembangan. Tes mencakup jam mulai, saldo minus,
konkurensi, expiry membership, konflik, window maju, durasi bulanan dan stop.

Booking biasa admin/kasir dapat memilih satu Value Pack pada checkout. Customer dapat mencentang beberapa Value Pack sekaligus; kuota dapat dibagi antar paket bahkan untuk satu slot. Olahraga, status aktif, dan aturan jam tetap diperiksa pada setiap paket. Pilihan ini tidak mengubah aturan rutin yang sudah ada. Saat membuat booking rutin, pilihan manual digantikan urutan otomatis paket lama lalu paket baru. Paket sumber aturan yang sudah kedaluwarsa tetap dapat dipakai oleh aturan lama, sesuai perilaku sebelumnya; paket lain harus masih aktif. Ledger mencatat paket yang benar-benar dipotong agar pembatalan mengembalikan kuota ke sumber yang tepat.

## Checkout customer dengan beberapa paket

Jalankan `npm run db:multi-membership-checkout` pada database tujuan dan `npm run db:generate` untuk setiap runtime backend/worker sebelum deploy versi ini. Migrasi mempertahankan semua ledger lama dan mengubah batas unik ledger menjadi pasangan detail booking/paket. Worker rutin tetap mencegah pemotongan ganda melalui lock booking dan pemeriksaan ledger.

Payload customer dapat mengirim `membershipUserIds` (pilihan paket) bersama `membershipCourtSlotIds` (slot yang ditanggung kuota), tanpa `membershipUserId`. Backend menghitung ulang alokasi di bawah lock wallet pelanggan dan menolak paket milik orang lain, paket tidak aktif, kuota kurang, atau jam yang tidak cocok. Sisa sesi dibulatkan per paket setelah seluruh durasi dialokasikan. Slot yang tidak dapat ditanggung penuh ditampilkan sebagai reguler oleh preview; backend menolak preview yang sudah tidak sesuai.

Setiap sumber potongan dicatat di ledger. Pembatalan dan hold kedaluwarsa mengembalikan kuota masing-masing paket sekali saja; pembayaran terlambat mencoba mengambil kembali kuota dari paket-paket yang sama. Reschedule memeriksa aturan jam semua paket yang membiayai slot. Booking historis tanpa ledger tetap memakai mekanisme lama. Pilihan customer untuk booking biasa tidak mengubah jadwal rutin admin.

Pemakaian Value Pack pada checkout customer bersifat opt-in: tidak ada paket yang dicentang saat halaman dibuka, dan `useMembership` default `false` pada API customer. Tanpa pilihan tersebut, booking memakai harga reguler dan tidak mengurangi kuota. Payload `recurringBooking` ditolak pada API customer; pembuatan/pratinjau/pengelolaan pengulangan hanya melalui endpoint admin dengan autentikasi staff. Scheduler memeriksa ulang relasi recurring occurrence di dalam transaksi sebelum mendebit; kepemilikan paket saja tidak memicu potongan otomatis. Status aktif booking yang sudah dikonfirmasi tetap menentukan pemotongan; penghentian perpanjangan membatalkan booking yang belum dimulai; sesi yang sudah dimulai tetap mengikuti pemotongan normal.
