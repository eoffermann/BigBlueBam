import { Pin, X, Loader2 } from 'lucide-react';
import { usePinnedMessages, useUnpinMessage } from '@/hooks/use-messages';
import { markdownToHtml, sanitizeHtml } from '@/lib/markdown';
import { formatRelativeTime } from '@/lib/utils';

interface PinnedMessagesPanelProps {
  channelId: string;
  onClose: () => void;
}

/**
 * The channel header's Pin button opens this list of pinned messages.
 * Unpinning is channel-admin only on the server; a 403 shows inline.
 */
export function PinnedMessagesPanel({ channelId, onClose }: PinnedMessagesPanelProps) {
  const { data: pins, isLoading, isError } = usePinnedMessages(channelId);
  const unpin = useUnpinMessage();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />
      <div className="relative z-10 w-full max-w-lg max-h-[80vh] overflow-y-auto custom-scrollbar bg-white dark:bg-zinc-900 rounded-xl shadow-xl border border-zinc-200 dark:border-zinc-700">
        <div className="flex items-center justify-between px-6 py-4 border-b border-zinc-200 dark:border-zinc-700 sticky top-0 bg-white dark:bg-zinc-900">
          <div className="flex items-center gap-2">
            <Pin className="h-5 w-5 text-zinc-400" />
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">Pinned messages</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="p-1.5 rounded-md text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="px-6 py-4 space-y-4">
          {isLoading && (
            <div className="flex justify-center py-6">
              <Loader2 className="h-5 w-5 animate-spin text-zinc-400" />
            </div>
          )}
          {isError && (
            <p className="text-sm text-red-600 dark:text-red-400">Couldn&apos;t load pinned messages.</p>
          )}
          {pins && pins.length === 0 && (
            <p className="text-sm text-zinc-500 py-6 text-center">No pinned messages in this channel yet.</p>
          )}
          {pins?.map((pin) => (
            <div key={pin.id} className="rounded-lg border border-zinc-200 dark:border-zinc-700 p-3">
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                  {pin.message.author.display_name}
                </span>
                <span className="text-xs text-zinc-500">{formatRelativeTime(pin.message.created_at)}</span>
              </div>
              <div
                className="text-sm text-zinc-700 dark:text-zinc-300 prose prose-sm dark:prose-invert max-w-none"
                // Same rendering path as the message timeline.
                dangerouslySetInnerHTML={{ __html: sanitizeHtml(markdownToHtml(pin.message.content)) }}
              />
              <div className="mt-2 flex justify-end">
                <button
                  type="button"
                  onClick={() => unpin.mutate({ channelId, messageId: pin.message_id })}
                  disabled={unpin.isPending}
                  className="text-xs text-zinc-500 hover:text-red-600 hover:underline disabled:opacity-50"
                >
                  Unpin
                </button>
              </div>
            </div>
          ))}
          {unpin.isError && (
            <p className="text-xs text-red-600 dark:text-red-400">
              Only channel admins can unpin messages.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
