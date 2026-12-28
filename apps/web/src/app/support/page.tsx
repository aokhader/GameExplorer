import type { Metadata } from 'next';
import Link from 'next/link';
import { LIMITS } from '@gameexplorer/shared';
import { SUPPORT_EMAIL } from '@/lib/support';

export const metadata: Metadata = {
  title: 'Support — GameExplorer',
  description: 'How to get help with GameExplorer on the web, iPhone, iPad and Android.',
};

const LINK = 'text-info hover:text-info-hover underline';

/**
 * The Support URL on both store listings. Apple requires one that leads to a
 * real way to contact the developer, so the address stays near the top as text,
 * not only behind a link: a reader with no mail app set up has to be able to
 * copy it. Like `/delete-account`, it must work without signing in.
 */
export default function SupportPage() {
  return (
    // pt-16 clears the fixed nav, the same shell every other page uses.
    <div className="relative min-h-svh pt-16">
      <main className="max-w-2xl mx-auto px-6 pt-6 pb-12">
        <h1 className="text-3xl font-bold mb-10">Support</h1>

        <div className="space-y-8 text-fg-muted leading-relaxed">
          <section>
            <h2 className="text-lg font-semibold text-fg mb-2">Contact us</h2>
            <p>
              For help with GameExplorer on the web, iPhone, iPad or Android, email{' '}
              <a
                href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent('GameExplorer — Support')}`}
                className={LINK}
              >
                {SUPPORT_EMAIL}
              </a>
              . One person runs GameExplorer and reads every message, so a reply can take a few
              days.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-semibold text-fg mb-2">Reporting a problem</h2>
            <p className="mb-3">These details help us find it:</p>
            <ul className="list-disc pl-5 space-y-2">
              <li>which game you were playing, and what you did just before it went wrong</li>
              <li>your phone, tablet or browser</li>
              <li>
                the app version, if you use the app: it&apos;s at the bottom of{' '}
                <span className="text-fg">Settings</span>
              </li>
            </ul>
            <p className="mt-3">Please don&apos;t send your password. We never need it.</p>
          </section>

          <section>
            <h2 className="text-lg font-semibold text-fg mb-2">Blocking or reporting a player</h2>
            <p>
              You can do both during an online game. In the app, open the game menu and tap{' '}
              <span className="text-fg">Block or report</span>. On the web, use the{' '}
              <span className="text-fg">⋯</span> button. A block takes effect right away. If the
              game is already over, email us the player&apos;s username and what happened.
            </p>
          </section>

          <section>
            <h2 className="text-lg font-semibold text-fg mb-2">Common questions</h2>
            <dl className="space-y-4">
              <div>
                <dt className="text-fg">I can&apos;t sign in</dt>
                <dd>
                  Email us from the address on your account, or tell us your username. If you signed
                  up with Google, Facebook or Apple, use that same button to sign in.
                </dd>
              </div>
              <div>
                <dt className="text-fg">Online play is slow to connect</dt>
                <dd>
                  The game server sleeps when nobody is playing. The first connection after that can
                  take around half a minute. If it doesn&apos;t connect, try once more.
                </dd>
              </div>
              <div>
                <dt className="text-fg">Some of my older games are gone</dt>
                <dd>
                  We keep your {LIMITS.GAMES_PER_TYPE} most recent games of each type. Older ones
                  are removed as you play. Your ratings aren&apos;t affected.
                </dd>
              </div>
              <div>
                <dt className="text-fg">I want to delete my account</dt>
                <dd>
                  You can do it yourself, or ask us to. The{' '}
                  <Link href="/delete-account" className={LINK}>
                    account deletion page
                  </Link>{' '}
                  explains both.
                </dd>
              </div>
            </dl>
          </section>

          <section>
            <p>
              See also our{' '}
              <Link href="/privacy" className={LINK}>
                Privacy Policy
              </Link>{' '}
              and{' '}
              <Link href="/terms" className={LINK}>
                Terms of Service
              </Link>
              .
            </p>
          </section>
        </div>
      </main>
    </div>
  );
}
