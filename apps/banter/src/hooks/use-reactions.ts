import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';

/** Toggle a reaction on a message (add if not present, remove if present) */
export function useToggleReaction() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      messageId,
      emoji,
    }: {
      channelId: string;
      messageId: string;
      emoji: string;
    }) =>
      // The route is POST /v1/messages/:id/reactions (a toggle). The old
      // /channels/:cid/messages/:mid/reactions path did not exist.
      api.post(`/messages/${messageId}/reactions`, { emoji }),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['messages', variables.channelId] });
    },
  });
}
