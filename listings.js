// Owner listings: everything a signed-in person can do with the properties they posted.
// Used by the website's My listings page and intended for the mobile app too.
//
//   GET    /api/mine             own listings, newest first
//   GET    /api/mine/:id         one own listing
//   POST   /api/mine             create a draft
//   PATCH  /api/mine/:id         edit (send only the fields that change)
//   POST   /api/mine/:id/submit  send a draft or rejected listing for approval
//   DELETE /api/mine/:id         remove
//
// POST and PATCH take JSON, or multipart/form-data when photos are attached (images, panorama).
// Errors are { error, code, fields? }.
import mongoose from 'mongoose';
import { v2 as cloudinary } from 'cloudinary';

export const TYPES = ['Flat', 'House/Villa', 'Plot', 'Commercial'];
export const LISTINGS = ['Sale', 'Rent'];
export const POSSESSION = ['Ready to Move', 'Under Construction'];
const MAX_DESCRIPTION = 2000;
const MAX_IMAGES = 8;
// Design document 10.1: a material change to a published listing (price, ownership, RERA data or media)
// goes back for review. Locality, property type, rooms, size, possession, description and Sale/Rent are included
// because they change what is being sold or what the price means. Only a title correction stays live.
const MATERIAL = ['price', 'listing', 'area', 'type', 'bhk', 'bathrooms', 'areaSqft', 'possession', 'description', 'images', 'panorama'];
const OWNER_FIELDS = 'title area bhk bathrooms areaSqft possession description type listing price sample images panorama status createdAt updatedAt +rejectionReason';

class ListingError extends Error {
  constructor(status, code, message, fields) { super(message); Object.assign(this, { status, code, fields }); }
}
const notFound = () => new ListingError(404, 'NOT_FOUND', 'Listing not found.');
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The optional details. Blank means "not stated". Problems are added to fields. Also used by POST /api/properties.
export function readDetails(body, fields = {}) {
  const values = {}, blank = key => body[key] === '' || body[key] === null;
  if (body.bathrooms !== undefined) {
    values.bathrooms = blank('bathrooms') ? 0 : Number(body.bathrooms);
    if (!Number.isInteger(values.bathrooms) || values.bathrooms < 0 || values.bathrooms > 20) fields.bathrooms = 'Bathrooms must be a whole number from 0 to 20.';
  }
  if (body.areaSqft !== undefined) {
    values.areaSqft = blank('areaSqft') ? 0 : Number(body.areaSqft);
    if (!(values.areaSqft >= 0 && values.areaSqft <= 10000000)) fields.areaSqft = 'Enter the size in square feet.';
  }
  if (body.possession !== undefined) {
    values.possession = blank('possession') ? '' : body.possession;
    if (values.possession && !POSSESSION.includes(values.possession)) fields.possession = `Choose one of: ${POSSESSION.join(', ')}.`;
  }
  if (body.description !== undefined) {
    values.description = typeof body.description === 'string' ? body.description.trim() : '';
    if (values.description.length > MAX_DESCRIPTION) fields.description = `Description must be ${MAX_DESCRIPTION} characters or fewer.`;
  }
  return values;
}

// Reads only known fields, so status, owner and the rest can never be set by the client.
function readFields(body, current) {
  const values = {}, fields = {};
  const has = key => body[key] !== undefined;
  for (const [key, max, label] of [['title', 150, 'Title'], ['area', 300, 'Locality']]) {
    if (!has(key)) continue;
    values[key] = typeof body[key] === 'string' ? body[key].trim() : '';
    if (values[key].length > max) fields[key] = `${label} must be ${max} characters or fewer.`;
  }
  if (has('price')) {
    const blank = body.price === '' || body.price === null;
    values.price = blank ? null : Number(body.price);
    if (!blank && !(Number.isFinite(values.price) && values.price >= 1)) fields.price = 'Enter a price of 1 or more.';
  }
  if (has('bhk')) {
    values.bhk = Number(body.bhk || 0);
    if (!Number.isInteger(values.bhk) || values.bhk < 0 || values.bhk > 20) fields.bhk = 'Bedrooms must be a whole number from 0 to 20.';
  }
  Object.assign(values, readDetails(body, fields));
  for (const [key, allowed] of [['type', TYPES], ['listing', LISTINGS]]) {
    if (!has(key)) continue;
    values[key] = body[key];
    if (!allowed.includes(body[key]) && body[key] !== current?.[key]) fields[key] = `Choose one of: ${allowed.join(', ')}.`;
  }
  if (has('keepImages')) {
    let keep = body.keepImages;
    if (typeof keep === 'string') { try { keep = JSON.parse(keep); } catch { keep = null; } }
    // Only photos already on this listing can be kept; new ones must be uploaded.
    if (!Array.isArray(keep) || keep.some(url => !current?.images.includes(url))) fields.keepImages = 'Keep only photos that are already on this listing.';
    else values.images = [...new Set(keep)];
  }
  if (String(body.removePanorama) === 'true') values.panorama = '';
  if (Object.keys(fields).length) throw new ListingError(400, 'VALIDATION_ERROR', Object.values(fields)[0], fields);
  return values;
}
function requireComplete(listing) {
  const fields = {};
  if (!listing.title) fields.title = 'Enter a property title.';
  if (!listing.area) fields.area = 'Enter a locality.';
  if (!(listing.price >= 1)) fields.price = 'Enter a valid price.';
  if (Object.keys(fields).length) throw new ListingError(400, 'VALIDATION_ERROR', Object.values(fields)[0], fields);
}

export function listingRoutes({ app, Property, auth, isStaff, parseUpload, uploadImage }) {
  const handle = fn => async (req, res, next) => {
    try { await fn(req, res); } catch (error) {
      if (!(error instanceof ListingError)) return next(error);
      res.status(error.status).json({ error: error.message, code: error.code, ...(error.fields && { fields: error.fields }) });
    }
  };
  // Every lookup goes through here: someone else's listing looks the same as one that does not exist.
  const findOwn = async req => {
    const found = mongoose.isValidObjectId(req.params.id)
      && await Property.findOne({ _id: req.params.id, owner: req.user._id, status: { $ne: 'archived' } }).select(OWNER_FIELDS);
    if (!found) throw notFound();
    return found;
  };
  // Writes only if the status is unchanged, so an edit cannot slip in alongside an approval.
  const update = async (req, current, changes) => {
    const saved = await Property.findOneAndUpdate({ _id: current._id, owner: req.user._id, status: current.status }, changes, { new: true }).select(OWNER_FIELDS);
    if (!saved) throw new ListingError(409, 'CONFLICT', 'This listing was just updated elsewhere. Reload it and try again.');
    return saved;
  };
  const discard = assets => Promise.all(assets.map(asset => cloudinary.uploader.destroy(asset.publicId).catch(error => console.error('Cloudinary cleanup failed:', error.message))));

  // Uploads attached photos, runs write(values), and deletes the uploads again if anything fails.
  async function withUploads(req, values, existingImages, write) {
    const images = req.files?.images ?? [], panorama = req.files?.panorama?.[0];
    if (!images.length && !panorama) return write(values);
    const kept = values.images ?? existingImages;
    if (kept.length + images.length > MAX_IMAGES) throw new ListingError(400, 'VALIDATION_ERROR', `A listing can have up to ${MAX_IMAGES} photos.`, { images: `Up to ${MAX_IMAGES} photos.` });
    const config = cloudinary.config();
    if (!(config.cloud_name && config.api_key && config.api_secret)) throw new ListingError(503, 'STORAGE_UNAVAILABLE', 'Property image storage is not configured. Add Cloudinary credentials to the backend environment.');
    const results = await Promise.allSettled([
      ...images.map(file => uploadImage(file, 'realestate/listings')),
      ...(panorama ? [uploadImage(panorama, 'realestate/panoramas')] : [])
    ]);
    const uploaded = results.filter(r => r.status === 'fulfilled').map(r => r.value);
    try {
      const failed = results.find(r => r.status === 'rejected');
      if (failed) {
        console.error('Property image upload failed:', failed.reason?.message);
        throw new ListingError(502, 'UPLOAD_FAILED', 'Could not upload property photos. Your changes were not saved; please try again.');
      }
      const urls = uploaded.map(asset => asset.url);
      return await write({
        ...values,
        ...(images.length && { images: [...kept, ...urls.slice(0, images.length)] }),
        ...(panorama && { panorama: urls[images.length] })
      });
    } catch (error) { await discard(uploaded); throw error; }
  }

  app.get('/api/mine', auth, handle(async (req, res) => {
    // The superadmin screen shows every listing, minus other people's private drafts and removed ones.
    const filter = req.user.role === 'superadmin' ? { status: { $nin: ['draft', 'archived'] } } : { owner: req.user._id, status: { $ne: 'archived' } };
    res.json(await Property.find(filter).select(`${OWNER_FIELDS} owner`).sort('-_id'));
  }));
  app.get('/api/mine/:id', auth, handle(async (req, res) => res.json(await findOwn(req))));

  app.post('/api/mine', auth, parseUpload, handle(async (req, res) => {
    const values = readFields(req.body ?? {});
    const created = await withUploads(req, values, [], final => Property.create({ ...final, owner: req.user._id, status: 'draft' }));
    res.status(201).json({ message: 'Draft saved.', listing: await Property.findById(created._id).select(OWNER_FIELDS) });
  }));

  app.patch('/api/mine/:id', auth, parseUpload, handle(async (req, res) => {
    const current = await findOwn(req), values = readFields(req.body ?? {}, current);
    if (current.status !== 'draft') requireComplete({ ...current.toObject(), ...values });
    const listing = await withUploads(req, values, [...current.images], final => {
      const review = current.status === 'approved' && !isStaff(req.user)
        && MATERIAL.some(key => final[key] !== undefined && !sameValue(final[key], current[key]));
      return update(req, current, { ...final, ...(review && { status: 'pending' }) });
    });
    const message = current.status === 'approved' && listing.status === 'pending' ? 'Saved. Your listing is waiting for approval again.'
      : listing.status === 'draft' ? 'Draft saved.' : 'Changes saved.';
    res.json({ message, listing });
  }));

  app.post('/api/mine/:id/submit', auth, handle(async (req, res) => {
    const current = await findOwn(req);
    if (!['draft', 'rejected'].includes(current.status)) throw new ListingError(409, 'ALREADY_SUBMITTED', 'This listing has already been submitted.');
    requireComplete(current);
    if (req.body?.confirmAuthority !== true) throw new ListingError(400, 'VALIDATION_ERROR', 'Confirm that you are allowed to list this property.', { confirmAuthority: 'Required.' });
    const staff = isStaff(req.user);
    const listing = await update(req, current, { $set: { status: staff ? 'approved' : 'pending', authorityConfirmedAt: new Date() }, $unset: { rejectionReason: 1 } });
    res.json({ message: staff ? 'Property published' : 'Submitted for admin approval', listing });
  }));

  // A draft was never public, so it is deleted. Anything submitted is archived: hidden everywhere, but kept
  // so that past enquiries still point to it (design document 8.3).
  app.delete('/api/mine/:id', auth, handle(async (req, res) => {
    const current = await findOwn(req);
    if (current.status !== 'draft') await update(req, current, { status: 'archived' });
    else if (!(await Property.findOneAndDelete({ _id: current._id, owner: req.user._id, status: 'draft' }))) throw notFound();
    res.json({ message: 'Listing removed.' });
  }));
}
