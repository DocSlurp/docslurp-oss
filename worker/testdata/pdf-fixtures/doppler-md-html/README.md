The streaming converter's HTML output (`pdftomarkdown --stream --html -f 1 -l 1 -- FILE`, what the VM guest runs), from Doppler
built from the pinned commit (`worker/doppler.json`, 41f107762d072c67ea0803bb88866df0f819c155), for the table fixtures:
`born-digital-tables.test.ts` checks that table repair handles HTML tables as it handles pipe tables.

The `-legacy.pdf.md` copy preserves the 0.2.4 two-line header output for testing repairs of older documents.
