/**
 * The phone's Add tab: files (bills, statements, policies, from Files, Photos or the camera — the
 * importer), a scan of paper mail, or the scanned library. The tab used to open the scanner alone,
 * which takes a photo and nothing else, so on the phone there was no way to add a PDF from Files.
 */
import { useNavigate } from 'react-router-dom';
import { Segmented } from '../ios';

export type AddView = 'files' | 'scan' | 'library';
const PATH: Record<AddView, string> = { files: '/import', scan: '/scan', library: '/scan?tab=library' };

export default function AddSwitch({ value }: { value: AddView }) {
  const navigate = useNavigate();
  return (
    <Segmented<AddView> label="Add files, scan mail or the library" value={value}
      onChange={v => navigate(PATH[v], { replace: true })}
      options={[{ value: 'files', label: 'Files' }, { value: 'scan', label: 'Scan' }, { value: 'library', label: 'Library' }]} />
  );
}
