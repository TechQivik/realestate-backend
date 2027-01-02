import { Router } from 'express';
import mongoose from 'mongoose';
import { ApiError, invalid, isId, notFound, send, strings } from './http.js';
import { summary } from './properties.js';

const MAX_LISTS = 20;
const { ObjectId } = mongoose.Schema.Types;
const Shortlist = mongoose.model('Shortlist', new mongoose.Schema({
  userId: { type: ObjectId, required: true },
  name: { type: String, required: true },
  isDefault: { type: Boolean, default: false },
  propertyIds: { type: [ObjectId], default: [] }
}, { timestamps: true })
  .index({ userId: 1, createdAt: 1 })
  .index({ userId: 1 }, { name: 'one_default_per_user', unique: true, partialFilterExpression: { isDefault: true } }));

export const shortlistRoutes = ({ Property, requireUser }) => {
  const router = Router();
  const ensureDefault = async userId => {
    const open = () => Shortlist.findOneAndUpdate({ userId, isDefault: true }, { $setOnInsert: { name: 'Saved homes' } }, { upsert: true, new: true });
    // Two first requests at once can both try to insert. The unique index stops the second, which then finds the first.
    try { return await open(); } catch (error) { if (error.code !== 11000) throw error; return open(); }
  };
  // "default" works as an id, so the app can save a home without looking the list up first.
  const ownList = async req => {
    if (req.params.id === 'default') return { _id: (await ensureDefault(req.user._id))._id, userId: req.user._id };
    if (!isId(req.params.id)) throw notFound('List not found');
    return { _id: req.params.id, userId: req.user._id };
  };
  const view = async lists => {
    const ids = lists.flatMap(list => list.propertyIds);
    const homes = new Map((await Property.find({ _id: { $in: ids }, status: 'approved' }).select('-owner').lean()).map(p => [String(p._id), summary(p)]));
    return lists.map(list => {
      const propertyIds = list.propertyIds.map(String).reverse();
      return { id: list.id, name: list.name, isDefault: list.isDefault, propertyIds, items: propertyIds.map(id => homes.get(id)).filter(Boolean) };
    });
  };
  const change = async (req, res, update) => {
    const list = await Shortlist.findOneAndUpdate(await ownList(req), update, { new: true });
    if (!list) throw notFound('List not found');
    send(res, (await view([list]))[0]);
  };

  router.get('/shortlists', requireUser, async (req, res) => {
    await ensureDefault(req.user._id);
    send(res, await view(await Shortlist.find({ userId: req.user._id }).sort({ isDefault: -1, createdAt: 1 })));
  });
  router.post('/shortlists', requireUser, async (req, res) => {
    const { name } = strings(req.body, ['name']);
    if (!name || name.length > 60) throw invalid({ name: 'Enter a name of up to 60 characters' });
    if (await Shortlist.countDocuments({ userId: req.user._id }) >= MAX_LISTS) throw new ApiError(409, 'LIMIT_REACHED', `You can keep up to ${MAX_LISTS} lists`);
    const list = await Shortlist.create({ userId: req.user._id, name });
    send(res, (await view([list]))[0], { status: 201 });
  });
  router.post('/shortlists/:id/items', requireUser, async (req, res) => {
    const { propertyId } = strings(req.body, ['propertyId']);
    if (!isId(propertyId)) throw invalid({ propertyId: 'Enter a valid property id' });
    if (!(await Property.exists({ _id: propertyId, status: 'approved' }))) throw notFound('This property is not available');
    await change(req, res, { $addToSet: { propertyIds: propertyId } });
  });
  router.delete('/shortlists/:id/items/:propertyId', requireUser, async (req, res) => {
    if (!isId(req.params.propertyId)) throw invalid({ propertyId: 'Enter a valid property id' });
    await change(req, res, { $pull: { propertyIds: req.params.propertyId } });
  });
  return router;
};
