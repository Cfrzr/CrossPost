// What each request may contain. Anything of the wrong type, length or format is refused before the route runs, and
// fields that aren't listed are dropped.
const { z } = require('zod');

const say = (error) => ({ error });
const str = (max, message = 'That request wasn\'t valid') => z.string(say(message)).max(max, say('That text is too long'));
const bool = z.boolean(say('That request wasn\'t valid'));
const optional = (s) => s.optional();

const password = str(200, 'Fill in your password');
const code = str(20, 'Fill in the code');
const username = str(254, 'Fill in a username or email');
const channel = z.enum(['youtube', 'facebook', 'instagram', 'tiktok'], say('Unknown platform'));
const youtubePrivacy = z.enum(['public', 'unlisted', 'private'], say('Unknown visibility'));
const timing = z.enum(['queue', 'anytime'], say('Unknown timing'));
const when = str(40, 'Pick a time');
const tz = str(60, 'Unknown time zone');
const daily = z.union([z.number(), z.string().max(5)], say('Pick a number from 1 to 20'));
// Names the app files videos under. Never a word that means something to JavaScript itself.
const key = z.string(say('Unknown video')).regex(/^[\w:.~-]{1,300}$/, say('Unknown video')).refine((k) => !['__proto__', 'constructor', 'prototype'].includes(k), say('Unknown video'));
const link = str(2000).refine((u) => { try { return /^https?:$/.test(new URL(u).protocol); } catch { return false; } }, say('The link must start with http:// or https://'));

const shapes = {
  login: z.object({ username, password, remember: optional(str(5)) }),
  loginCode: z.object({ code }),
  signup: z.object({ username, password, agree: z.literal(true, say('Tick the box to agree to the privacy policy and terms')), website: optional(str(200)), captcha: optional(str(2048)) }),
  metaPage: z.object({ pageId: str(64, 'Unknown page') }),
  changePassword: z.object({ current: password, next: password }),
  confirm: z.object({ password, code: optional(code) }),
  code: z.object({ code }),
  onOff: z.object({ on: bool }),
  addUser: z.object({ username, password }),
  newPassword: z.object({ password }),
  post: z.object({
    title: optional(str(500)), description: optional(str(10_000)), channels: optional(str(200)), scheduledAt: optional(when),
    queue: optional(z.enum(['0', '1'], say('That request wasn\'t valid'))), madeForKids: optional(z.enum(['0', '1'], say('That request wasn\'t valid'))),
    youtubePrivacy: optional(youtubePrivacy),
    tiktokPrivacy: optional(z.enum(['PUBLIC_TO_EVERYONE', 'FOLLOWER_OF_CREATOR', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'], say('Unknown visibility'))),
  }),
  resolve: z.object({ channel, posted: bool }),
  movePost: z.object({ queue: optional(bool), scheduledAt: optional(when) }),
  match: z.object({ id: key, same: bool }),
  mark: z.object({ key, channel, at: optional(when.nullable()), url: optional(z.union([z.literal(''), z.null(), link], say('The link must start with http:// or https://'))) }),
  unmark: z.object({ key, channel }),
  reply: z.object({ channel: z.enum(['youtube', 'facebook', 'instagram'], say('Unknown platform')), id: key, text: str(2000, 'Write a reply first') }),
  commentDone: z.object({ channel: z.enum(['youtube', 'facebook', 'instagram'], say('Unknown platform')), id: key, done: bool }),
  calendar: z.object({ from: when, to: when }),
  queueTimes: z.object({ tz, times: z.array(z.object({ days: z.array(z.number(), say('Pick at least one day')).max(7), time: str(5, 'Pick a time') }), say('Add a time')).max(100, say('That\'s too many times')) }),
  newWorkflow: z.object({
    name: optional(str(200)), mode: optional(z.enum(['new', 'backlog', 'both'], say('Pick which videos'))),
    destinations: z.array(z.enum(['youtube', 'facebook', 'instagram'], say('Unknown platform')), say('Pick at least one platform to post to')).max(3),
    dailyLimit: optional(daily), timing: optional(timing), youtubePrivacy: optional(youtubePrivacy), madeForKids: optional(bool), tz: optional(tz),
  }),
  changeWorkflow: z.object({ enabled: optional(bool), timing: optional(timing), dailyLimit: optional(daily.nullable()) }),
};

// The cleaned-up values, or { error } saying what's wrong with the first bad one.
function read(name, value) {
  const r = shapes[name].safeParse(value ?? {});
  return r.success ? { value: r.data } : { error: r.error.issues[0].message };
}
const check = (name, where = 'body') => (req, res, next) => {
  const { value, error } = read(name, req[where]);
  if (error) return res.status(400).json({ error });
  req[where] = value;
  next();
};

const ID = /^[\w-]{1,64}$/; // every id in an address

module.exports = { check, read, ID };
