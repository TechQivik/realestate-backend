// Lead stages and site visits (design document sections 10.2, 10.3 and appendix A).
// A lead is an Enquiry. The business is the enquiry's `owner`; the buyer is its `sender`.
import mongoose from 'mongoose';

export const LEAD_STAGES = ['NEW', 'CONTACTED', 'QUALIFIED', 'VISIT_SCHEDULED', 'VISIT_COMPLETED', 'NEGOTIATION', 'BOOKING', 'WON', 'LOST', 'NURTURE', 'SPAM'];
export const VISIT_STATUSES = ['REQUESTED', 'CONFIRMED', 'RESCHEDULE_REQUESTED', 'CANCELLED', 'COMPLETED', 'NO_SHOW'];
const OPEN = ['REQUESTED', 'CONFIRMED', 'RESCHEDULE_REQUESTED'];
const BEFORE_VISIT = ['NEW', 'CONTACTED', 'QUALIFIED', 'NURTURE'];

// The document does not define visiting hours. Change them here: India time, one-hour slots, every day.
const FIRST_HOUR = 10, LAST_HOUR = 18, DAYS_AHEAD = 60;
const HOUR = 3600000, DAY = 24 * HOUR, IST = 5.5 * HOUR;

// Added to the Enquiry schema. Enquiries saved before this feature have no stage and read as NEW, so no migration is needed.
export const leadFields = {
  stage: { type: String, enum: LEAD_STAGES, default: 'NEW' },
  stageAt: Date,
  nextActionAt: Date
};
// What GET /api/enquiries returns. Buyers read that list too, so it must never include stages or follow-ups.
export const ENQUIRY_FIELDS = 'property email phone owner sender';

const istDate = date => new Date(date.getTime() + IST).toISOString().slice(0, 10);
const dayStart = text => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(text))) return null;
  const day = new Date(`${text}T00:00:00+05:30`);
  return !Number.isNaN(day.getTime()) && istDate(day) === text ? day : null;
};
export const slotsFor = (text, now = Date.now()) => {
  const day = dayStart(text);
  if (!day || day.getTime() > now + DAYS_AHEAD * DAY) return [];
  return Array.from({ length: LAST_HOUR - FIRST_HOUR }, (_, i) => new Date(day.getTime() + (FIRST_HOUR + i) * HOUR)).filter(slot => slot.getTime() > now);
};
const asSlot = value => {
  const start = new Date(typeof value === 'string' ? value : NaN);
  if (Number.isNaN(start.getTime())) return null;
  return slotsFor(istDate(start)).find(slot => slot.getTime() === start.getTime()) ?? null;
};
const text = (value, max = 1000) => String(value ?? '').trim().slice(0, max);
const fail = (status, message) => Object.assign(new Error(message), { status });

export async function registerLeads({ app, auth, blocked, User, Property, Enquiry }) {
  const { Schema, model } = mongoose, id = Schema.Types.ObjectId;
  const Activity = model('LeadActivity', new Schema({
    lead: { type: id, required: true }, actorId: id, actor: String,
    type: { type: String, enum: ['STAGE', 'NOTE', 'VISIT', 'FOLLOW_UP'], required: true },
    content: String, from: String, to: String, occurredAt: { type: Date, default: Date.now }
  }, { collection: 'lead_activities' }).index({ lead: 1, occurredAt: 1 }));
  const visitSchema = new Schema({
    lead: { type: id, ref: 'Enquiry', required: true }, property: { type: id, ref: 'Property', required: true },
    owner: { type: id, required: true }, buyer: id, requestedBy: id,
    startAt: { type: Date, required: true }, endAt: { type: Date, required: true },
    status: { type: String, enum: VISIT_STATUSES, required: true },
    open: { type: Boolean, required: true }, // true while the visit holds its time slot
    proposedBy: { type: String, enum: ['BUSINESS', 'BUYER'] },
    stageBefore: String, reason: String, outcome: String, rating: Number, feedback: String
  }, { timestamps: true });
  // The database enforces these, so two requests at the same moment cannot both win.
  visitSchema.index({ owner: 1, startAt: 1 }, { unique: true, partialFilterExpression: { open: true } });
  visitSchema.index({ lead: 1 }, { unique: true, partialFilterExpression: { open: true } });
  const Visit = model('Visit', visitSchema);
  await Promise.all([Visit.init(), Activity.init()]);

  const route = handler => async (req, res, next) => {
    try { await handler(req, res); } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      if (error.code === 11000) return res.status(409).json({ error: error.keyPattern?.lead ? 'This lead already has an open visit.' : 'That time has just been taken. Choose another slot.' });
      next(error);
    }
  };
  const isBoss = u => u.role === 'superadmin';
  const owns = u => isBoss(u) ? {} : { owner: u._id };
  const same = (a, b) => Boolean(a && b && String(a) === String(b));
  const sideOf = (u, record, buyer) => isBoss(u) || same(record.owner, u._id) ? 'BUSINESS' : same(buyer, u._id) ? 'BUYER' : null;
  const log = (lead, user, entry) => Activity.create({ lead: lead._id ?? lead, actorId: user._id, actor: user.name || user.email, ...entry });
  const findLead = async req => {
    const lead = await Enquiry.findOne({ _id: req.params.id, ...owns(req.user) });
    if (!lead) throw fail(404, 'Lead not found');
    return lead;
  };
  // Changes the stage only if it is still the one we read. `null` also matches old enquiries with no stage.
  const moveStage = async (lead, to, user, content) => {
    const from = lead.stage;
    const moved = await Enquiry.findOneAndUpdate({ _id: lead._id, stage: from === 'NEW' ? { $in: [null, 'NEW'] } : from }, { stage: to, stageAt: new Date() }, { new: true });
    if (moved) await log(lead, user, { type: 'STAGE', from, to, content });
    return moved;
  };
  const when = date => date.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  const leadView = (l, visit) => ({
    _id: l._id, property: l.property, email: l.email, phone: l.phone, stage: l.stage, stageAt: l.stageAt ?? null,
    nextActionAt: l.nextActionAt ?? null, createdAt: l._id.getTimestamp(), ...(visit !== undefined && { visit })
  });
  const visitView = (v, side) => ({
    _id: v._id, lead: v.lead?._id ?? v.lead, property: v.property, startAt: v.startAt, endAt: v.endAt, status: v.status,
    proposedBy: v.proposedBy ?? null, reason: v.reason ?? '', rating: v.rating ?? null, feedback: v.feedback ?? '',
    // The outcome is the business's private note.
    ...(side === 'BUSINESS' && { outcome: v.outcome ?? '', ...(v.lead?.phone && { contact: { email: v.lead.email, phone: v.lead.phone } }) })
  });

  app.get('/api/leads', auth, route(async (req, res) => {
    const scope = owns(req.user), stage = String(req.query.stage ?? '');
    if (stage && !LEAD_STAGES.includes(stage)) throw fail(400, 'Choose a valid stage.');
    const filter = { ...scope, ...(stage && { stage: stage === 'NEW' ? { $in: [null, 'NEW'] } : stage }) };
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(req.query.limit)) || 20)), page = Math.max(1, Math.trunc(Number(req.query.page)) || 1);
    const [leads, total, groups] = await Promise.all([
      Enquiry.find(filter).sort('-_id').skip((page - 1) * limit).limit(limit).populate('property', 'title area'),
      Enquiry.countDocuments(filter),
      Enquiry.aggregate([{ $match: scope }, { $group: { _id: { $ifNull: ['$stage', 'NEW'] }, count: { $sum: 1 } } }])
    ]);
    const visits = await Visit.find({ lead: { $in: leads.map(l => l._id) }, open: true });
    const counts = Object.fromEntries(LEAD_STAGES.map(s => [s, groups.find(g => g._id === s)?.count ?? 0]));
    res.json({ leads: leads.map(l => { const v = visits.find(x => same(x.lead, l._id)); return leadView(l, v ? visitView(v, 'BUSINESS') : null); }), counts, total, page, limit });
  }));
  app.get('/api/leads/:id', auth, route(async (req, res) => {
    const lead = await findLead(req);
    await lead.populate('property', 'title area');
    const [activities, visits] = await Promise.all([Activity.find({ lead: lead._id }).sort('-occurredAt -_id').limit(200).select('-actorId -__v'), Visit.find({ lead: lead._id }).sort('-startAt')]);
    res.json({ lead: leadView(lead), activities, visits: visits.map(v => visitView(v, 'BUSINESS')) });
  }));
  app.patch('/api/leads/:id', auth, route(async (req, res) => {
    const lead = await findLead(req), { stage, from, note, nextActionAt } = req.body ?? {};
    if (stage === undefined && nextActionAt === undefined) throw fail(400, 'Choose a stage or a follow-up date.');
    const followUp = nextActionAt ? dayStart(nextActionAt) : null;
    if (nextActionAt && !followUp) throw fail(400, 'Choose a valid follow-up date.');
    if (stage !== undefined) {
      if (!LEAD_STAGES.includes(stage)) throw fail(400, 'Choose a valid stage.');
      if (from !== undefined && from !== lead.stage) throw fail(409, 'This lead was changed by someone else. Check the latest stage and try again.');
      if (stage === lead.stage) throw fail(400, 'The lead is already at this stage.');
      if (stage === 'VISIT_SCHEDULED' && !(await Visit.exists({ lead: lead._id, status: { $in: ['CONFIRMED', 'RESCHEDULE_REQUESTED'] } }))) throw fail(409, 'Book a visit first. The lead then moves to this stage by itself.');
      if (stage === 'VISIT_COMPLETED' && !(await Visit.exists({ lead: lead._id, status: 'COMPLETED' }))) throw fail(409, 'Record a completed visit first. The lead then moves to this stage by itself.');
      if (['LOST', 'SPAM'].includes(stage) && await Visit.exists({ lead: lead._id, open: true })) throw fail(409, 'This lead has an open visit. Cancel the visit first.');
      if (!(await moveStage(lead, stage, req.user, text(note)))) throw fail(409, 'This lead was changed by someone else. Check the latest stage and try again.');
    }
    if (nextActionAt !== undefined) {
      await Enquiry.updateOne({ _id: lead._id }, followUp ? { nextActionAt: followUp } : { $unset: { nextActionAt: 1 } });
      await log(lead, req.user, { type: 'FOLLOW_UP', content: followUp ? `Follow-up set for ${nextActionAt}` : 'Follow-up cleared' });
    }
    res.json({ message: stage !== undefined ? 'Lead stage updated' : 'Follow-up updated' });
  }));
  app.post('/api/leads/:id/activities', auth, route(async (req, res) => {
    const lead = await findLead(req), content = text(req.body?.content, 2000);
    if (!content) throw fail(400, 'Write a note first.');
    await log(lead, req.user, { type: 'NOTE', content });
    res.status(201).json({ message: 'Note added' });
  }));

  // Visits: the business or the buyer on the lead may use these. Anyone else gets "not found".
  const leadForVisit = async (leadId, user) => {
    const lead = mongoose.isValidObjectId(leadId) ? await Enquiry.findById(String(leadId)) : null;
    const side = lead && sideOf(user, lead, lead.sender);
    if (!side) throw fail(404, 'Lead not found');
    if (!lead.owner) throw fail(409, 'This lead has no business assigned, so a visit cannot be booked.');
    return { lead, side };
  };
  const checkBusiness = async owner => {
    const business = await User.findById(owner).select('role until disabled');
    if (!business || blocked(business)) throw fail(409, 'This business is not taking visits at the moment.');
  };
  app.get('/api/visit-slots', auth, route(async (req, res) => {
    const { lead } = await leadForVisit(req.query.lead, req.user);
    if (!dayStart(req.query.date)) throw fail(400, 'Choose a valid date.');
    const slots = slotsFor(String(req.query.date));
    const taken = (await Visit.find({ owner: lead.owner, open: true, startAt: { $in: slots } }).select('startAt')).map(v => v.startAt.getTime());
    res.json({ date: req.query.date, timeZone: 'Asia/Kolkata', slots: slots.filter(s => !taken.includes(s.getTime())).map(s => ({ startAt: s, endAt: new Date(s.getTime() + HOUR) })) });
  }));
  app.get('/api/visits', auth, route(async (req, res) => {
    const filter = isBoss(req.user) ? {} : { $or: [{ owner: req.user._id }, { buyer: req.user._id }] };
    const visits = await Visit.find(filter).sort('-open startAt').limit(200).populate('property', 'title area').populate('lead', 'email phone');
    res.json(visits.map(v => visitView(v, sideOf(req.user, v, v.buyer))));
  }));
  app.post('/api/visits', auth, route(async (req, res) => {
    const { lead, side } = await leadForVisit(req.body?.lead, req.user);
    if (!(await Property.exists({ _id: lead.property, status: { $ne: 'archived' } }))) throw fail(404, 'This property is no longer listed.');
    await checkBusiness(lead.owner);
    if (['LOST', 'SPAM'].includes(lead.stage)) throw fail(409, side === 'BUSINESS' ? 'This lead is closed. Move it to an open stage first.' : 'This enquiry is closed. Please send a new enquiry.');
    const startAt = asSlot(req.body?.startAt);
    if (!startAt) throw fail(400, 'Choose one of the available visit times.');
    const status = side === 'BUSINESS' ? 'CONFIRMED' : 'REQUESTED';
    const visit = await Visit.create({ lead: lead._id, property: lead.property, owner: lead.owner, buyer: lead.sender, requestedBy: req.user._id, startAt, endAt: new Date(startAt.getTime() + HOUR), status, open: true });
    await log(lead, req.user, { type: 'VISIT', to: status, content: `Visit ${status === 'CONFIRMED' ? 'booked' : 'requested'} for ${when(startAt)}` });
    if (status === 'CONFIRMED') await visitConfirmed(visit, req.user);
    res.status(201).json({ message: status === 'CONFIRMED' ? 'Visit booked' : 'Visit requested. The business will confirm the time.', visit: visitView(visit, side) });
  }));
  async function visitConfirmed(visit, user) {
    const lead = await Enquiry.findById(visit.lead);
    if (BEFORE_VISIT.includes(lead?.stage) && await moveStage(lead, 'VISIT_SCHEDULED', user, 'Visit confirmed')) await Visit.updateOne({ _id: visit._id }, { stageBefore: lead.stage });
  }

  app.patch('/api/visits/:id', auth, route(async (req, res) => {
    const visit = await Visit.findById(req.params.id), side = visit && sideOf(req.user, visit, visit.buyer);
    if (!side) throw fail(404, 'Visit not found');
    const body = req.body ?? {}, to = body.status, host = side === 'BUSINESS', past = visit.startAt.getTime() <= Date.now();

    if (to === undefined && body.rating !== undefined) {
      const rating = Number(body.rating);
      if (!same(visit.buyer, req.user._id)) throw fail(403, 'Only the buyer can rate a visit.');
      if (visit.status !== 'COMPLETED') throw fail(409, 'You can rate a visit after it is completed.');
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw fail(400, 'Choose a rating from 1 to 5.');
      await Visit.updateOne({ _id: visit._id }, { rating, feedback: text(body.feedback) });
      await log(visit.lead, req.user, { type: 'VISIT', content: `Buyer rated the visit ${rating} out of 5` });
      return res.json({ message: 'Thank you for your feedback' });
    }
    if (!VISIT_STATUSES.includes(to) || to === 'REQUESTED') throw fail(400, 'Choose a valid visit action.');
    if (!visit.open) throw fail(409, 'This visit is already closed.');
    const change = { status: to, open: OPEN.includes(to) };
    let content, followUp;
    if (to === 'CONFIRMED') {
      if (visit.status === 'CONFIRMED') throw fail(409, 'This visit is already confirmed.');
      // The business may confirm its own proposal only by stating that the buyer agreed, for example on the phone.
      const waitingFor = visit.status === 'REQUESTED' || visit.proposedBy === 'BUYER' ? 'BUSINESS' : 'BUYER';
      if (waitingFor !== side && !(host && body.buyerAgreed === true)) throw fail(409, host ? 'The buyer has not accepted this time yet.' : 'The business has not confirmed this time yet.');
      if (past) throw fail(409, 'This time has passed. Propose a new time.');
      if (host) await checkBusiness(visit.owner);
      content = `Visit confirmed for ${when(visit.startAt)}${waitingFor !== side ? ' (buyer agreed directly)' : ''}`;
    } else if (to === 'RESCHEDULE_REQUESTED') {
      const startAt = asSlot(body.startAt);
      if (!startAt) throw fail(400, 'Choose one of the available visit times.');
      if (startAt.getTime() === visit.startAt.getTime()) throw fail(400, 'Choose a different time.');
      Object.assign(change, { startAt, endAt: new Date(startAt.getTime() + HOUR), proposedBy: side, reason: text(body.reason) });
      content = `New time proposed by the ${host ? 'business' : 'buyer'}: ${when(startAt)}`;
    } else if (to === 'CANCELLED') {
      change.reason = text(body.reason);
      if (host && !change.reason) throw fail(400, 'Give a reason for cancelling.');
      content = `Visit cancelled by the ${host ? 'business' : 'buyer'}${change.reason ? `: ${change.reason}` : ''}`;
    } else {
      if (!host) throw fail(403, 'Only the business can record the outcome.');
      if (visit.status !== 'CONFIRMED') throw fail(409, 'Confirm the visit before recording its outcome.');
      if (!past) throw fail(409, 'You can record the outcome after the visit starts.');
      change.outcome = text(body.outcome);
      if (to === 'COMPLETED' && !change.outcome) throw fail(400, 'Write the outcome of the visit.');
      if (body.followUpAt && !(followUp = dayStart(body.followUpAt))) throw fail(400, 'Choose a valid follow-up date.');
      content = `${to === 'COMPLETED' ? 'Visit completed' : 'Buyer did not attend'}${change.outcome ? `: ${change.outcome}` : ''}`;
    }
    // Apply only if nobody changed the visit since we read it.
    const saved = await Visit.findOneAndUpdate({ _id: visit._id, status: visit.status, startAt: visit.startAt }, change, { new: true });
    if (!saved) throw fail(409, 'This visit was changed by someone else. Check the latest details and try again.');
    await log(visit.lead, req.user, { type: 'VISIT', from: visit.status, to, content });
    if (followUp) await Enquiry.updateOne({ _id: visit.lead }, { nextActionAt: followUp });
    if (to === 'CONFIRMED') await visitConfirmed(saved, req.user);
    const lead = await Enquiry.findById(visit.lead);
    if (to === 'COMPLETED' && lead && [...BEFORE_VISIT, 'VISIT_SCHEDULED'].includes(lead.stage)) await moveStage(lead, 'VISIT_COMPLETED', req.user, 'Visit completed');
    // No visit is scheduled any more, so the lead goes back to where it was.
    if (['CANCELLED', 'NO_SHOW'].includes(to) && lead?.stage === 'VISIT_SCHEDULED') await moveStage(lead, saved.stageBefore || 'CONTACTED', req.user, to === 'CANCELLED' ? 'Visit cancelled' : 'Buyer did not attend');
    res.json({ message: { CONFIRMED: 'Visit confirmed', RESCHEDULE_REQUESTED: 'New time proposed', CANCELLED: 'Visit cancelled', COMPLETED: 'Visit outcome saved', NO_SHOW: 'Marked as not attended' }[to], visit: visitView(saved, side) });
  }));
}
