// Interaction router (§12 custom_id registry, §13 handling rules). Thin by
// design: verify happened in index.ts; here it's parse → guards → dispatch.

import type { Cfg, Env, Interaction } from '../types';
import { IT } from '../types';
import { respond } from '../discord';
import { getEventByGuild, getGuild } from '../db';
import { displayNameOf, shortRef } from '../util';
import { HCtx, managerOnly, stale } from './common';
import { handleSetup, isAdmin } from './setup';
import * as mgr from './manager';
import * as reco from './reco';
import * as deadline from './deadline';
import * as requests from './requests';
import * as folder from './folder';
import { showHistory } from './history';
import { backupNow } from './backup';
import { changeBlacklist, showBlacklist } from './blacklist';
import { tidyReply } from '../tidy';
import * as taste from './taste';
import * as reviews from './reviews';
import * as su from './signup';

// Actions any member may use; everything else under ax:/axm: is manager-only (§13.2).
const PARTICIPANT_ACTIONS = new Set([
  'signup', 'signup_again', 'signup_cont', 'signup_confirm', 'signup_restart', 'signup_force',
  'edit_signup', 'withdraw', 'score', 'cancel',
  'reco', 'reco_pick', 'reco_again', 'reco_send', 'reco_ok', 'reco_no',
  'reco_undo', 'reco_undo_pick', 'req', 'req_reply', 'history', 'taste', 'taste_link', 'taste_with',
]);
const PARTICIPANT_MODALS = new Set(['signup_a', 'signup_b', 'score', 'reco_kw', 'reco_send', 'req_send', 'req_answer', 'taste_save']);

export async function routeInteraction(
  env: Env, cfg: Cfg, ec: ExecutionContext, i: Interaction,
): Promise<Response> {
  if (i.type === IT.PING) return respond.pong();

  try {
    const response = await dispatch(env, cfg, ec, i);
    await tidyManagerReply(env, ec, i, response);
    return response;
  } catch (e) {
    const ref = shortRef();
    console.error(`[${ref}] interaction failed`, e instanceof Error ? `${e.message}\n${e.stack}` : e);
    return respond.ephemeral({ content: `⚠ Something went wrong (\`${ref}\`) — try again.` });
  }
}

/** Only for clicks in the manager channel. Never allowed to fail the click. */
async function tidyManagerReply(
  env: Env, ec: ExecutionContext, i: Interaction, response: Response,
): Promise<void> {
  if (!i.guild_id || !i.channel_id || i.type === IT.COMMAND) return;
  const guild = await getGuild(env, i.guild_id).catch(() => null);
  if (guild?.manager_channel_id !== i.channel_id) return;
  ec.waitUntil(tidyReply(env, i, response.clone()).catch((e) => console.error('reply tidy failed', e)));
}

async function dispatch(env: Env, cfg: Cfg, ec: ExecutionContext, i: Interaction): Promise<Response> {
  if (!i.guild_id || !i.member) {
    return respond.ephemeral({ content: 'This bot only works inside a server.' });
  }

  if (i.type === IT.COMMAND) {
    if (i.data?.name === 'setup') return handleSetup(env, cfg, ec, i);
    return respond.ephemeral({ content: 'Unknown command.' });
  }

  const customId = i.data?.custom_id ?? '';
  // `ax:{action}[:{arg}[:{arg2}]]` — reco buttons carry the owner id and the
  // recommendation id (§12).
  const [ns, action = '', arg = '', arg2 = ''] = customId.split(':');
  const isModal = i.type === IT.MODAL;
  if ((ns !== 'ax' && ns !== 'axm') || !action) {
    return respond.ephemeral({ content: 'Unknown control.' });
  }

  const guild = await getGuild(env, i.guild_id);
  if (!guild) {
    return respond.ephemeral({ content: '⚙ Run `/setup init` first (needs Administrator).' });
  }
  const event = await getEventByGuild(env, i.guild_id);
  // Access to the manager channel IS the manager permission. Discord will not
  // deliver a component or modal interaction from a channel the user cannot
  // see, and channel_id is set by Discord on the signed payload, so a click
  // arriving from the manager channel proves the clicker can read it. Who may
  // manage is therefore edited where it belongs — the channel's own
  // permissions — with no bot-managed role to keep in sync.
  const isManager = isAdmin(i) ||
    (guild.manager_channel_id !== null && i.channel_id === guild.manager_channel_id);

  const c: HCtx = {
    env, cfg, ec, i, guild, event,
    userId: i.member.user.id,
    displayName: displayNameOf(i.member),
    isManager,
  };

  const participant = isModal ? PARTICIPANT_MODALS.has(action) : PARTICIPANT_ACTIONS.has(action);
  if (!participant && !isManager) return managerOnly(guild);

  if (isModal) {
    switch (action) {
      case 'basics': return mgr.basicsSubmit(c);
      case 'open': return mgr.openSignupsSubmit(c);
      case 'item': return mgr.itemSubmit(c, arg);
      case 'grouping': return mgr.groupingSubmit(c);
      case 'reco_start': return mgr.recoStartSubmit(c);
      case 'launch': return mgr.launchSubmit(c);
      case 'deadline': return deadline.deadlineSubmit(c, arg);
      case 'folder': return folder.folderSubmit(c);
      case 'signup_a': return su.signupModalA(c);
      case 'signup_b': return su.signupModalB(c);
      case 'score': return su.rateSubmit(c);
      case 'reco_kw': return reco.recoModalKw(c);
      case 'reco_send': return reco.recoSendSubmit(c);
      case 'taste_save': return taste.linkSubmit(c);
      case 'req_send': return requests.requestSubmit(c, arg);
      case 'req_answer': return requests.replySubmit(c, arg);
      default: return stale(c, 'This form is from an older version.');
    }
  }

  switch (action) {
    // shared
    case 'cancel': return mgr.cancel();
    // IDLE / any
    case 'new_event': return mgr.newEvent(c);
    case 'google': return mgr.connectGoogle(c);
    // DRAFTING
    case 'basics': return mgr.basicsModal(c);
    case 'autostop': return mgr.autostopToggle(c);
    case 'item_add': return mgr.itemAdd(c);
    case 'item_menu': return mgr.itemMenu(c);
    case 'item_pick': return mgr.itemPick(c);
    case 'item_edit': return mgr.itemEditModal(c, arg);
    case 'item_up': return mgr.itemMove(c, arg, 'up');
    case 'item_down': return mgr.itemMove(c, arg, 'down');
    case 'item_del': return mgr.itemDelete(c, arg);
    case 'open': return arg === 'go' ? mgr.openSignupsGo(c) : mgr.openSignups(c);
    case 'discard': return arg === 'go' ? mgr.discardGo(c) : mgr.discard(c);
    // SIGNUP_OPEN / MATCHING (manager)
    case 'stop': return arg === 'go' ? mgr.stopSignupsGo(c) : mgr.stopSignups(c);
    case 'reopen': return arg === 'go' ? mgr.reopenSignupsGo(c) : mgr.reopenSignups(c);
    case 'shuffle': return mgr.shuffle(c);
    case 'grouping': return mgr.groupingModal(c);
    case 'validate': return mgr.validate(c);
    case 'rm_confirm': return mgr.removalConfirm(c, arg);
    case 'rm_restore': return mgr.removalRestore(c, arg);
    case 'reco_start': return arg === 'go' ? mgr.recoStartGo(c) : mgr.recoStartModal(c);
    // RECOMMENDING (manager)
    case 'back_matching': return arg === 'go' ? mgr.backMatchingGo(c) : mgr.backMatching(c);
    case 'roster':
      return arg === 'go' ? mgr.rosterApplyGo(c, arg2)
        : arg === 'restore' ? mgr.rosterRestore(c)
        : mgr.rosterReview(c);
    case 'launch': return arg === 'go' ? mgr.launchGo(c) : mgr.launchModal(c);
    case 'deadline': return deadline.deadlineModal(c);
    case 'folder': return folder.folderModal(c);
    case 'backup': return backupNow(c);
    // RUNNING … REVEALED (manager)
    case 'review_channel': return reviews.setReviewChannel(c);
    case 'review_check': return reviews.checkReviews(c);
    // RUNNING / RECOMMENDING (manager)
    case 'refresh': return mgr.refreshStatus(c);
    case 'remind': return arg === 'go' ? mgr.remindNowGo(c) : mgr.remindNow(c);
    case 'close':
      return arg === 'gallery' ? mgr.closeGo(c) : mgr.closeReviews(c);
    // REVEALED (manager)
    case 'finish': return arg === 'go' ? mgr.finishGo(c) : mgr.finish(c);
    // any non-IDLE state (manager)
    case 'abort': return arg === 'go' ? mgr.abortGo(c) : mgr.abort(c);
    // participant wizard
    case 'signup': return su.signupStart(c);
    case 'signup_cont': return su.signupContinue(c);
    case 'signup_again': return su.signupAgain(c);
    case 'signup_restart': return su.signupRestart(c);
    case 'signup_force': return su.signupForce(c);
    case 'signup_confirm': return su.signupConfirm(c);
    case 'score': return su.rateModal(c, arg);
    case 'withdraw': return arg === 'go' ? su.withdrawGo(c) : su.withdraw(c);
    // participant recommending phase (v3)
    case 'reco': return reco.recoOpen(c, arg);
    case 'reco_pick': return reco.recoPick(c);
    case 'reco_again': return reco.recoAgain(c);
    case 'reco_send': return reco.recoSend(c);
    case 'req': return requests.requestModal(c, arg);
    case 'history': return showHistory(c);
    case 'taste': return taste.showTaste(c);
    case 'taste_link': return taste.linkModal(c);
    case 'taste_with': return taste.compareWith(c);
    case 'blacklist': return showBlacklist(c);
    case 'bl_limit': return changeBlacklist(c, 'limit');
    case 'bl_block': return changeBlacklist(c, 'block');
    case 'bl_remove': return changeBlacklist(c, 'remove');
    case 'req_reply': return requests.replyModal(c, arg2);
    case 'reco_ok': return reco.recoApprove(c, arg, arg2);
    case 'reco_no': return reco.recoDecline(c, arg, arg2);
    case 'reco_undo': return reco.recoUndoMenu(c, arg);
    case 'reco_undo_pick': return reco.recoUndoPick(c, arg);
    // Legacy ids: a panel pinned by an older deploy is still live in someone's
    // channel, so its buttons keep working rather than answering "unknown
    // control". Nothing current emits these.
    case 'view_event': return mgr.refreshStatus(c);      // pre-3.1
    case 'edit_signup': return su.signupStart(c);        // pre-3.2
    default:
      return stale(c, 'This control is from an older version of the panel.');
  }
}
