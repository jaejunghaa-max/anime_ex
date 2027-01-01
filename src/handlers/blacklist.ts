// 🚫 Blacklist: managers restrict a member for future sign-ups. Nothing here
// touches a sign-up that already exists; the manager adds people by hand.

import { respond, row } from '../discord';
import { HCtx } from './common';

export type Rule = 'limit' | 'block';

export async function ruleFor(c: HCtx): Promise<Rule | null> {
  const r = await c.env.DB.prepare('SELECT rule FROM blacklist WHERE guild_id = ?1 AND user_id = ?2')
    .bind(c.guild.guild_id, c.userId).first<{ rule: Rule }>();
  return r?.rule ?? null;
}

const userMenu = (action: string, placeholder: string) =>
  row({ type: 5, custom_id: `ax:${action}`, placeholder, min_values: 1, max_values: 1 });

async function view(c: HCtx, note = ''): Promise<Record<string, unknown>> {
  const res = await c.env.DB.prepare('SELECT user_id, rule FROM blacklist WHERE guild_id = ?1 ORDER BY rule, user_id')
    .bind(c.guild.guild_id).all<{ user_id: string; rule: Rule }>();
  const of = (rule: Rule) => {
    const ids = res.results.filter((r) => r.rule === rule).map((r) => `<@${r.user_id}>`);
    if (!ids.length) return 'nobody';
    return ids.slice(0, 30).join(', ') + (ids.length > 30 ? ` and ${ids.length - 30} more` : '');
  };
  return {
    content:
      `${note ? `${note}\n\n` : ''}🚫 **Blacklist** (applies to new sign-ups and sign-up edits)\n` +
      `**Can only ask for 1 anime:** ${of('limit')}\n**Cannot sign up:** ${of('block')}`,
    components: [
      userMenu('bl_limit', 'Limit someone to 1 anime…'),
      userMenu('bl_block', 'Stop someone from signing up…'),
      userMenu('bl_remove', 'Remove someone from the blacklist…'),
    ],
    allowed_mentions: { parse: [] },
  };
}

/** [🚫 Blacklist] */
export async function showBlacklist(c: HCtx): Promise<Response> {
  return respond.ephemeral(await view(c));
}

export async function changeBlacklist(c: HCtx, change: Rule | 'remove'): Promise<Response> {
  const user = c.i.data?.values?.[0];
  if (!user) return showBlacklist(c);
  if (change === 'remove') {
    await c.env.DB.prepare('DELETE FROM blacklist WHERE guild_id = ?1 AND user_id = ?2')
      .bind(c.guild.guild_id, user).run();
  } else {
    await c.env.DB.prepare(
      `INSERT INTO blacklist (guild_id, user_id, rule) VALUES (?1, ?2, ?3)
       ON CONFLICT(guild_id, user_id) DO UPDATE SET rule = excluded.rule`,
    ).bind(c.guild.guild_id, user, change).run();
  }
  const done = change === 'remove' ? `Removed <@${user}>.`
    : change === 'limit' ? `<@${user}> can now only ask for 1 anime.`
    : `<@${user}> can no longer sign up.`;
  return respond.update(await view(c, done));
}
