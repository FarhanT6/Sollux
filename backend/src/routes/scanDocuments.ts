import { archiveHeader } from '../services/streamOriginal';
import { archiveId, reviewPdf } from '../services/archiveReview';
import { PDFDocument } from 'pdf-lib';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../config/db';
import { attachDbUser } from '../middleware/requireAuth';
import { downloadDocument, uploadDocument, getSignedDocumentUrl } from '../services/s3Service';
import { classifyDocument } from '../services/documentClassifyService';
import { fileUploadedDocument } from '../services/documentFiling';

const router = Router();
router.use(attachDbUser);

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

// GET / — list documents, optionally filtered by property/category
router.get('/', async (req, res, next) => {
  try {
    const { propertyId, category } = req.query;
    const documents = await db.document.findMany({
      where: {
        userId: req.dbUserId!,
        ...(propertyId === 'none' ? { propertyId: null } : propertyId ? { propertyId: propertyId as string } : {}),
        ...(category ? { category: category as any } : {}),
      },
      include: { property: { select: { id: true, address: true, nickname: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json(documents);
  } catch (err) { next(err); }
});

// POST /analyze — classify a scanned PDF and suggest a property + category.
// Does NOT save anything; the frontend confirms via POST / afterward.
router.post('/analyze', async (req, res, next) => {
  try {
    const { fileData } = req.body as { fileData?: string };
    if (!fileData) return res.status(400).json({ error: 'fileData (base64 PDF) is required' });

    const buffer = Buffer.from(fileData, 'base64');
    const { classified, match } = await classifyDocument(buffer, req.dbUserId!);

    const properties = await db.property.findMany({
      where: { userId: req.dbUserId! },
      select: { id: true, address: true, nickname: true },
      orderBy: { address: 'asc' },
    });

    res.json({ classified, match, properties });
  } catch (err) { next(err); }
});

const ConfirmSchema = z.object({
  fileData:   z.string(),
  filename:   z.string().optional(),
  propertyId: z.string().optional().nullable(),
  category:   z.enum(['UTILITY', 'INSURANCE', 'TAX', 'LEGAL', 'HOA', 'EXPENSE_RECEIPT', 'LEASE', 'APPLICATION', 'IDENTITY', 'SCREENING', 'MAINTENANCE', 'OTHER']),
  title:      z.string().min(1),
  archiveOnly: z.boolean().optional(),
  driveSourceId: z.string().regex(/^[\w-]{10,200}$/).optional(),
  pageCount:  z.number().int().min(1).default(1),
  notes:      z.string().optional().nullable(),
});

// POST / — save the confirmed document (uploads PDF to S3, creates the row)
router.post('/', async (req, res, next) => {
  try {
    const data = ConfirmSchema.parse(req.body);

    if (data.propertyId) {
      const prop = await db.property.findFirst({ where: { id: data.propertyId, userId: req.dbUserId! } });
      if (!prop) return res.status(404).json({ error: 'Property not found' });
    }

    const buffer = Buffer.from(data.fileData, 'base64');
    let pages = data.pageCount;
    let id: string | undefined;
    let notes = data.notes || null;
    if (data.archiveOnly) {
      if (!data.propertyId || buffer.subarray(0, 5).toString() !== '%PDF-')
        return res.status(400).json({ error: 'Choose a property and a PDF.' });
      id = archiveId(req.dbUserId!, data.propertyId, buffer);
      const prior = await db.document.findFirst({ where: { id, userId: req.dbUserId!, propertyId: data.propertyId } });
      if (prior) return res.json({ ...prior, duplicate: true });
      try {
        pages = (await PDFDocument.load(buffer, { updateMetadata: false })).getPageCount();
        if (pages < 1) throw Error('Empty PDF');
      } catch {
        return res.status(400).json({ error: 'Could not count pages. Check for a damaged or password-protected PDF.' });
      }
      const report = await reviewPdf(buffer, pages);
      const inv = report.invoices[0];
      const flags = report.issues.length;
      notes = [
        'Archive • ' + report.lines.length + ' lines',
        inv && ('Space ' + inv.unit + ' • ' + inv.period),
        inv && inv.chargesCents.total != null && ('Printed total $' + (inv.chargesCents.total / 100).toFixed(2)),
        flags && (flags + ' review flag(s) • ' + report.issues[0]),
        data.driveSourceId && ('https://drive.google.com/open?id=' + data.driveSourceId)
      ].filter(Boolean).join(' · ');
    }
    const key = id ? req.dbUserId + '/documents/' + data.propertyId + '/archive/' + id + '.pdf' : `${req.dbUserId}/documents/${data.propertyId || 'unfiled'}/${Date.now()}_${sanitizeFilename(data.filename || 'scan.pdf')}`;
    const s3Url = await uploadDocument(key, buffer);

    const document = await db.document.create({
      data: {
        id,
        userId:     req.dbUserId!,
        propertyId: data.propertyId || null,
        category:   data.category as any,
        title:      data.title,
        s3Key:      key,
        s3Url,
        pageCount:  pages,
        sourceType: data.archiveOnly ? 'ARCHIVE' : 'SCAN',
        notes,
      },
    });
    res.status(201).json(document);
  } catch (err) { next(err); }
});

// Rebuild a private evidence report from the saved original. Never call paid filing.
router.get('/:id/archive-review', async (req, res, next) => {
  try {
    const doc = await db.document.findFirst({ where: {
      id: req.params.id, userId: req.dbUserId!, sourceType: { in: ['ARCHIVE', 'DRIVE_ARCHIVE'] },
    } });
    if (!doc) return res.status(404).json({error:'Archive not found'});
    const stored=await db.originalTask.findFirst({where:{userId:req.dbUserId!,documentId:doc.id,status:{in:['verified','duplicate']}}});
    if(stored){
      try{
        const report=JSON.parse((await downloadDocument(doc.s3Key+'.review.json')).toString());
        res.set('Cache-Control','private, no-store');
        return res.json({...report,id:doc.id,propertyId:doc.propertyId,title:doc.title,category:doc.category,notes:doc.notes});
      }catch{ /* A PDF may be saved before OCR is available. */ }
    }
    const bytes = await downloadDocument(doc.s3Key);
    res.set('Cache-Control', 'private, no-store');
    res.json({id:doc.id, propertyId:doc.propertyId, title:doc.title, category:doc.category,
      notes:doc.notes, ...(await reviewPdf(bytes, doc.pageCount))});
  } catch (err) { next(err); }
});

// POST /:id/file — read an uploaded document and, when it is an insurance policy's (declarations, a signed
// proposal, a premium finance agreement), put it on that policy's account (services/documentFiling.ts). Bills are
// left as they are. `force` reads one that does not look like insurance from its words.
router.post('/:id/file', async (req, res, next) => {
  try {
    const doc = await db.document.findFirst({ where: { id: req.params.id, userId: req.dbUserId! }, select: { id: true } });
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    res.json(await fileUploadedDocument(req.dbUserId!, doc.id, undefined, { force: req.body?.force === true }));
  } catch (err) { next(err); }
});

// Return only an owned PDF whose bytes match the immutable archive identifier.
router.get('/:id/original', async (req,res,next)=>{
  try {
    const userId=req.dbUserId!;
    const propertyId=String(req.query.propertyId || '');
    const doc=await db.document.findFirst({where:{id:req.params.id,userId,propertyId,property:{userId},sourceType:{in:['ARCHIVE','DRIVE_ARCHIVE']}}});
    if(!doc)return res.status(404).json({error:'Archive not found'});
    const bytes=await downloadDocument(doc.s3Key);
    if(!archiveHeader(bytes) || archiveId(userId,propertyId,bytes)!==doc.id)
      return res.status(409).json({error:'Stored PDF failed integrity check'});
    res.set({'Cache-Control':'private, no-store','Content-Type':'application/pdf','Content-Disposition':'attachment; filename="original.pdf"'}).send(bytes);
  } catch(e){next(e)}
});

// GET /:id/url — signed URL to view the PDF
router.get('/:id/url', async (req, res, next) => {
  try {
    const doc = await db.document.findFirst({ where: { id: req.params.id, userId: req.dbUserId! } });
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    const url = await getSignedDocumentUrl(doc.s3Key);
    res.json({ url });
  } catch (err) { next(err); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const doc = await db.document.findFirst({ where: { id: req.params.id, userId: req.dbUserId! } });
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    await db.document.delete({ where: { id: req.params.id } });
    res.status(204).send();
  } catch (err) { next(err); }
});

export default router;
