// The Blank upload key rule (blank/<org>/<form>/<file>) lives in
// @bigbluebam/shared so the worker's blank-file-process job checks submission
// attachments exactly as blank-api does: a submission can only ever reference
// files uploaded to its own form.
export { isBlankUploadKey } from '@bigbluebam/shared';
