The streaming converter's HTML output (`pdftomarkdown --stream --html -f 1 -l 1 -- FILE`, what the VM guest runs), from Doppler
built from the pinned commit (`worker/doppler.json`, 67945ee5be0789fd1947d22068336c284d8de292), for the table fixtures:
`born-digital-tables.test.ts` checks that table repair handles HTML tables as it handles pipe tables.

The `-legacy.pdf.md` copy preserves the 0.2.4 two-line header output for testing repairs of older documents.
