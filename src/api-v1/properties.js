import { Router } from 'express';
import { invalid, isId, notFound, send, strings } from './http.js';

const LAKH = 100000;
// The website stores sale prices in lakh and rents in rupees. The v1 API always speaks rupees.
const TRANSACTIONS = { SALE: { listing: 'Sale', unit: LAKH, priceUnit: 'TOTAL' }, RENT: { listing: 'Rent', unit: 1, priceUnit: 'MONTHLY' } };
const CATEGORIES = { APARTMENT: 'Flat', INDEPENDENT_HOUSE: 'House/Villa', VILLA: 'House/Villa', PLOT: 'Plot', COMMERCIAL: 'Commercial' };
const CATEGORY_OF = { Flat: 'APARTMENT', 'House/Villa': 'INDEPENDENT_HOUSE', Plot: 'PLOT', Commercial: 'COMMERCIAL' };
const SORTS = { NEWEST: { _id: -1 }, PRICE_ASC: { price: 1, _id: -1 }, PRICE_DESC: { price: -1, _id: -1 } };
const FILTERS = ['transactionType', 'category', 'locality', 'city', 'bedrooms', 'minPrice', 'maxPrice', 'sort', 'page', 'limit'];

// Public fields only: no owner, no moderation status.
export const summary = p => {
  const transactionType = p.listing === 'Rent' ? 'RENT' : 'SALE', { unit, priceUnit } = TRANSACTIONS[transactionType];
  return {
    id: String(p._id), title: p.title, category: CATEGORY_OF[p.type] ?? 'OTHER', transactionType, bedrooms: p.bhk ?? 0,
    bathrooms: p.bathrooms ?? 0, areaSqft: p.areaSqft ?? 0, possession: p.possession ?? '', sample: Boolean(p.sample),
    price: { amount: Math.round(p.price * unit), currency: 'INR', priceUnit },
    location: { locality: p.area },
    media: { coverImage: p.images?.[0] ?? null, has360Tour: Boolean(p.panorama) },
    listedAt: p._id.getTimestamp().toISOString()
  };
};
const detail = p => ({ ...summary(p), description: p.description ?? '', media: { ...summary(p).media, images: p.images ?? [], panorama: p.panorama || null } });

const parse = (query, areaParts) => {
  const q = strings(query, FILTERS), fields = {};
  for (const key of Object.keys(q)) if (!q[key]) delete q[key];
  const whole = (key, fallback, max) => {
    if (!q[key]) return fallback;
    const n = Number(q[key]);
    if (!/^\d+$/.test(q[key]) || n < 1 || n > max) fields[key] = `Use a whole number from 1 to ${max}`;
    return n;
  };
  const page = whole('page', 1, 100000), limit = whole('limit', 20, 100);
  const transaction = Object.hasOwn(TRANSACTIONS, q.transactionType ?? 'SALE') ? TRANSACTIONS[q.transactionType ?? 'SALE'] : null;
  if (!transaction) fields.transactionType = 'Use SALE or RENT';
  const sort = Object.hasOwn(SORTS, q.sort ?? 'NEWEST') ? SORTS[q.sort ?? 'NEWEST'] : null;
  if (!sort) fields.sort = `Use ${Object.keys(SORTS).join(', ')}`;
  const filter = { status: 'approved', listing: transaction?.listing };
  if (q.category) {
    const names = q.category.split(',');
    if (names.every(name => Object.hasOwn(CATEGORIES, name))) filter.type = { $in: names.map(name => CATEGORIES[name]) };
    else fields.category = `Use ${Object.keys(CATEGORIES).join(', ')}`;
  }
  if (q.bedrooms) {
    const counts = q.bedrooms.split(',');
    if (counts.every(n => /^\d{1,2}$/.test(n))) filter.bhk = { $in: counts.map(Number) };
    else fields.bedrooms = 'Use whole numbers, such as 2,3';
  }
  const range = {};
  for (const [key, operator] of [['minPrice', '$gte'], ['maxPrice', '$lte']]) {
    if (!q[key]) continue;
    if (!/^\d+(\.\d+)?$/.test(q[key])) fields[key] = 'Use an amount in rupees';
    else range[operator] = Number(q[key]) / (transaction?.unit ?? 1);
  }
  if (range.$gte > range.$lte) fields.minPrice = 'Must not be more than maxPrice';
  if (Object.keys(range).length) filter.price = range;
  // Same matching as the website: any part of a picked address counts. locality and city must both match.
  const places = [q.locality, q.city].filter(Boolean).map(text => {
    const parts = areaParts(text);
    return { area: { $regex: (parts.length ? parts : [text]).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), $options: 'i' } };
  });
  if (places.length) filter.$and = places;
  if (Object.keys(fields).length) throw invalid(fields);
  return { filter, sort, page, limit };
};

export const propertyRoutes = ({ Property, areaParts }) => {
  const router = Router();
  router.get('/properties', async (req, res) => {
    const { filter, sort, page, limit } = parse(req.query, areaParts);
    const [rows, total] = await Promise.all([
      Property.find(filter).select('-owner').sort(sort).skip((page - 1) * limit).limit(limit).lean(),
      Property.countDocuments(filter)
    ]);
    send(res, rows.map(summary), { page, limit, total, totalPages: Math.ceil(total / limit) });
  });
  router.get('/properties/:id', async (req, res) => {
    const property = isId(req.params.id) && await Property.findOne({ _id: req.params.id, status: 'approved' }).select('-owner').lean();
    if (!property) throw notFound('This property is not available');
    send(res, detail(property));
  });
  return router;
};
