// 📨 Request Recommender Something: a short message from a recipient (who has
// received at least one pick) to their Secret Santa, and one short reply back.
// The recipient never learns who the Santa is. Messages are length-capped,
// stripped of links and mentions, and posted without pinging anyone they name.

import type { EventRow, SignupRow } from '../types';
import { modalFields } from '../types';
import { btn, editMessage, editOriginal, modalText, postMessage, respond, row } from '../discord';
import { loopContext, recosOf } from '../db';
import { now } from '../util';
import { bg, HCtx, stale } from './common';

export const MESSAGE_MAX = 200;
export const REQUEST_LIMIT = 3;

/** One line, no links, no pings. Null when nothing is left. */
export function cleanMessage(raw: string): string | null {
  const t = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\b(?:https?:\/\/|www\.|discord\.gg\/)\S+/gi, '')
    .replace(/<[@#][!&]?\d+>|@(?:everyone|here)/g, '')
    .replace(/[[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t ? t.slice(0, MESSAGE_MAX) : null;
}

const CLOSED = 'Requests are only open during the recommending phase.';

interface Request { id: number; signup_id: number; message: string; reply: string | null }

const sentBy = async (c: HCtx, signupId: number): Promise<number> =>
  (await c.env.DB.prepare('SELECT COUNT(*) AS n FROM reco_requests WHERE signup_id = ?1')
    .bind(signupId).first<{ n: number }>())?.n ?? 0;

/** The recipient's side of the guards, shared by the button and the submit. */
async function asRecipient(c: HCtx, owner: string): Promise<
  { e: EventRow; me: SignupRow; santa: SignupRow; used: number } | Response
> {
  const e = c.event;
  if (!e || e.state !== 'RECOMMENDING') return stale(c, CLOSED);
  if (owner !== c.userId) return respond.ephemeral({ content: `🔒 These buttons belong to <@${owner}>.` });
  const { all, loops, recos, indexOfUser } = await loopContext(c.env, e.event_id);
  const idx = indexOfUser(c.userId);
  if (idx < 0) return respond.ephemeral({ content: 'Only participants can send requests.' });
  const me = all[idx]!;
  if (recosOf(recos, me.signup_id).length === 0) {
    return respond.ephemeral({ content: 'You can send a request once your first recommendation arrives.' });
  }
  const used = await sentBy(c, me.signup_id);
  if (used >= REQUEST_LIMIT) {
    return respond.ephemeral({ content: `📨 You have used all **${REQUEST_LIMIT}** requests for this exchange.` });
  }
  return { e, me, santa: all[loops.santa[idx]!]!, used };
}

/** [📨 Request Recommender Something] */
export async function requestModal(c: HCtx, owner: string): Promise<Response> {
  const ctx = await asRecipient(c, owner);
  if (ctx instanceof Response) return ctx;
  return respond.modal(`axm:req_send:${owner}`, 'Request your recommender', [
    modalText('message', 'Your request', {
      max: MESSAGE_MAX, paragraph: true, placeholder: 'Something shorter, please',
      description: `Keep it kind. ${REQUEST_LIMIT - ctx.used} of ${REQUEST_LIMIT} requests left.`,
    }),
  ]);
}

export async function requestSubmit(c: HCtx, owner: string): Promise<Response> {
  const ctx = await asRecipient(c, owner);
  if (ctx instanceof Response) return ctx;
  const { e, me, santa } = ctx;
  const message = cleanMessage(modalFields(c.i.data?.components).get('message') ?? '');
  if (!message) return respond.ephemeral({ content: '⚠ There was nothing to send.' });
  if (!santa.thread_id) {
    return respond.ephemeral({ content: '⏳ Your recommender’s thread is still being set up — try again in a minute.' });
  }
  bg(c, async () => {
    // The limit is part of the insert, so two quick submits cannot both pass.
    const res = await c.env.DB.prepare(
      `INSERT INTO reco_requests (event_id, signup_id, message, created_at)
       SELECT ?1, ?2, ?3, ?4 WHERE (SELECT COUNT(*) FROM reco_requests WHERE signup_id = ?2) < ?5`,
    ).bind(e.event_id, me.signup_id, message, now(), REQUEST_LIMIT).run();
    if ((res.meta.changes ?? 0) === 0) {
      await editOriginal(c.env, c.i.token, { content: '📨 You have no requests left.' });
      return;
    }
    const id = Number(res.meta.last_row_id);
    try {
      await postMessage(c.env, santa.thread_id!, {
        content: `<@${santa.user_id}> 📨 **${me.display_name}** would like to ask you something:\n> ${message}`,
        components: [row(btn(`ax:req_reply:${santa.user_id}:${id}`, '💬 Reply'))],
        allowed_mentions: { users: [santa.user_id] },
      });
    } catch (err) {
      // Not delivered, so it does not count.
      await c.env.DB.prepare('DELETE FROM reco_requests WHERE id = ?1').bind(id).run();
      throw err;
    }
    await editOriginal(c.env, c.i.token, {
      content: `📨 Sent to your recommender:\n> ${message}`, allowed_mentions: { parse: [] },
    });
  });
  return respond.deferEphemeral();
}

/** The Santa's side. The pairing is re-derived: a roster edit may have moved it. */
async function asSanta(c: HCtx, id: string): Promise<
  { request: Request; recipient: SignupRow } | Response
> {
  const e = c.event;
  if (!e || e.state !== 'RECOMMENDING') return stale(c, CLOSED);
  const request = await c.env.DB
    .prepare('SELECT * FROM reco_requests WHERE id = ?1 AND event_id = ?2')
    .bind(Number(id), e.event_id).first<Request>();
  const { all, loops, indexOfUser } = await loopContext(c.env, e.event_id);
  const idx = indexOfUser(c.userId);
  const recipient = idx >= 0 ? all[loops.recipient[idx]!]! : null;
  if (!request || !recipient || recipient.signup_id !== request.signup_id) {
    return respond.ephemeral({ content: '🔒 This request is not yours to answer.' });
  }
  if (request.reply !== null) return respond.ephemeral({ content: 'You already replied to this one.' });
  return { request, recipient };
}

/** [💬 Reply] */
export async function replyModal(c: HCtx, id: string): Promise<Response> {
  const ctx = await asSanta(c, id);
  if (ctx instanceof Response) return ctx;
  return respond.modal(`axm:req_answer:${ctx.request.id}`, 'Reply to the request', [
    modalText('message', 'Your reply (you stay anonymous)', {
      max: MESSAGE_MAX, paragraph: true, placeholder: 'Sure, I will look for a shorter one!',
      description: 'Keep it kind, and do not say who you are.',
    }),
  ]);
}

export async function replySubmit(c: HCtx, id: string): Promise<Response> {
  const ctx = await asSanta(c, id);
  if (ctx instanceof Response) return ctx;
  const { request, recipient } = ctx;
  const reply = cleanMessage(modalFields(c.i.data?.components).get('message') ?? '');
  if (!reply) return respond.ephemeral({ content: '⚠ There was nothing to send.' });
  if (!recipient.thread_id) {
    return respond.ephemeral({ content: '⏳ Their thread is still being set up — try again in a minute.' });
  }
  bg(c, async () => {
    const claim = await c.env.DB.prepare('UPDATE reco_requests SET reply = ?1 WHERE id = ?2 AND reply IS NULL')
      .bind(reply, request.id).run();
    if ((claim.meta.changes ?? 0) === 0) {
      await editOriginal(c.env, c.i.token, { content: 'You already replied to this one.' });
      return;
    }
    try {
      await postMessage(c.env, recipient.thread_id!, {
        content: `<@${recipient.user_id}> 💬 Your Secret Santa replied.\n` +
          `You asked:\n> ${request.message}\nThey said:\n> ${reply}`,
        allowed_mentions: { users: [recipient.user_id] },
      });
    } catch (err) {
      await c.env.DB.prepare('UPDATE reco_requests SET reply = NULL WHERE id = ?1').bind(request.id).run();
      throw err;
    }
    // Retire the Reply button on the request message.
    if (c.i.channel_id && c.i.message?.id) {
      await editMessage(c.env, c.i.channel_id, c.i.message.id, { components: [] }).catch(() => {});
    }
    await editOriginal(c.env, c.i.token, { content: `💬 Reply sent:\n> ${reply}`, allowed_mentions: { parse: [] } });
  });
  return respond.deferEphemeral();
}
