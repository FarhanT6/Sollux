# Offline Drive archive import

Run from backend on Node 22+ with the generated Prisma client. Use a staging database and private bucket first. This tool accepts reviewed local data, not Drive credentials. It starts no app, model client, worker, mailer or payment service. Existing scheduled jobs are independent. Storage and database operations can cost money.

Keep manifests, PDFs and journals outside Git in private storage. Supply the internal User.id (not Clerk ID), DATABASE_URL and, if archiving files, AWS_S3_BUCKET, AWS_REGION and AWS credentials for the intended account. Use a current AWS SDK supporting IfNoneMatch. Downloads require the same bucket as the app.

    node --test scripts/import-drive.test.cjs
    node scripts/import-drive.cjs preview USER_ID /private/batch.json
    node scripts/import-drive.cjs apply USER_ID /private/batch.json /private/run.json
    node scripts/import-drive.cjs undo USER_ID /private/run.json

Example synthetic array with one row per existing property. Omit pdfs for metadata only. Replace the placeholder digest with the lowercase SHA-256 of the reviewed PDF. Paths are relative to the working directory. Only use trusted manifests and local files.

    [{
      "propertyId":"example","address":"1 Demo Rd","sourceId":"exampleDriveID",
      "fields":{"acquisitionPrice":"125000.00","acquisitionDate":"2024-07-01"},
      "history":[{"sourceId":"exampleDriveID","date":"2024-07-01","title":"Closing","detail":"Final statement reviewed"}],
      "pdfs":[{"path":"/private/closing.pdf","title":"Closing statement","sourceId":"exampleDriveID","category":"CONTRACT","pages":1,"sha256":"REPLACE"}]
    }]

Fields also allow county, ownerEntity, apn and lotSqft. Use one evidence source per fields block. Property updates fill blanks only. History goes to property notes on the timeline. PDF files are archived as standalone Document records, without creating policies, statements, balances or leases. Inspect older records manually for duplicates in other tables or with other keys. Compare titles and Drive identifiers before running. The PDF check verifies header and digest, not page count, content or safety.

Preview performs no writes. Apply rechecks after storage staging and uses one serializable transaction. Use small batches. If staging or commit fails, stored objects can remain. Never delete them automatically. A journal written before commit may exist after a failed commit. Check whether the transaction committed before using it. Only use the original trusted journal on the same database. Undo rejects changed rows and retains S3 objects. Keep journals encrypted and do not reuse their paths.
