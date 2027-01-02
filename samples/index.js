// One-step sample properties, for the superadmin only.
//
//   POST   /api/samples   add the samples, or put them back as they were
//   DELETE /api/samples   remove every sample and its pictures
//
// Real listings are never touched: both calls only change listings that have sample: true.
import { fileURLToPath } from 'url';
import { v2 as cloudinary } from 'cloudinary';
import { IMAGE_NAMES, SAMPLES } from './list.js';

const FOLDER = 'realestate/samples';
const AT_ONCE = 5;
// A fixed id per sample, dated 2020, so that "newest first" puts every real listing above the samples.
const idOf = index => `5e0be100${(index + 1).toString(16).padStart(16, '0')}`;
const fileOf = name => fileURLToPath(new URL(`./images/${name}.webp`, import.meta.url));

async function inTurns(items, work) {
  const queue = [...items];
  const results = await Promise.allSettled(Array.from({ length: AT_ONCE }, async () => { while (queue.length) await work(queue.shift()); }));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

export function sampleRoutes({ app, auth, boss, Property }) {
  let busy = false;
  const oneAtATime = work => async (req, res) => {
    if (busy) return res.status(409).json({ error: 'The samples are being changed right now. Wait a minute and try again.' });
    busy = true;
    try { await work(req, res); } catch (error) {
      console.error('Sample properties failed:', error?.message ?? error);
      res.status(502).json({ error: 'The samples could not be changed. Check the Cloudinary settings and try again.' });
    } finally { busy = false; }
  };

  app.post('/api/samples', auth, boss, oneAtATime(async (req, res) => {
    const config = cloudinary.config();
    if (!(config.cloud_name && config.api_key && config.api_secret)) return res.status(503).json({ error: 'Property image storage is not configured. Add Cloudinary credentials to the backend environment.' });
    const urls = {};
    // Every picture is uploaded before the first listing is added, so a failure leaves the site as it was.
    await inTurns(IMAGE_NAMES, async name => {
      const result = await cloudinary.uploader.upload(fileOf(name), { public_id: `${FOLDER}/${name}`, overwrite: true, resource_type: 'image' });
      urls[name] = result.secure_url;
    });
    const samples = SAMPLES.map(({ about, title, images, panorama, ...fields }, index) => ({
      ...fields, _id: idOf(index), title: `Sample: ${title}`, images: images.map(name => urls[name]), panorama: urls[panorama],
      description: `${about}\n\nThis is a sample to show how the site works. It is not a real property, and the pictures are drawings.`,
      sample: true, status: 'approved', owner: req.user._id
    }));
    await Property.deleteMany({ sample: true });
    await Property.insertMany(samples);
    res.status(201).json({ message: `${samples.length} sample properties are on the site.`, count: samples.length });
  }));

  app.delete('/api/samples', auth, boss, oneAtATime(async (req, res) => {
    const { deletedCount } = await Property.deleteMany({ sample: true });
    // The listings are gone by now, so a picture that cannot be deleted is only logged.
    await inTurns(IMAGE_NAMES, name => cloudinary.uploader.destroy(`${FOLDER}/${name}`).catch(error => console.error('Cloudinary cleanup failed:', error?.message ?? error)));
    res.json({ message: deletedCount ? `${deletedCount} sample properties were removed.` : 'There are no sample properties to remove.', count: deletedCount });
  }));
}
