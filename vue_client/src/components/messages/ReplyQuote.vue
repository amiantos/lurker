<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  An IRCv3 reply's quote (#993): the answered line, as the first line of the
  reply's body. A deleted parent (#1013) still jumps: its placeholder is there.
  Outside the buffer (#998) it is `static` and the row's click jumps to the reply.
-->

<template>
  <span
    class="reply-quote"
    :class="{ missing: !parent, static: $props.static }"
    :title="live ? 'Jump to this message' : undefined"
    :role="live ? 'button' : undefined"
    :tabindex="live ? 0 : undefined"
    @click="onClick"
    @keydown.enter.space="onKey"
    ><span class="reply-mark" role="img" aria-label="In reply to">╭─</span
    ><span class="reply-text"
      ><template v-if="parent"
        >{{ marks[0]
        }}<NickRef
          :nick="parent.nick"
          :self="parent.self"
          :network-id="networkId"
          :plain="!!parent.relayBot"
        />{{ marks[1] }}
        <span
          v-if="parent.relaySource"
          class="reply-relay"
          :title="`Relayed via ${parent.relayBot}`"
          >[{{ parent.relaySource }}] </span
        ><template v-if="parent.redacted">message deleted</template
        ><template v-else>{{ replyExcerpt(parent.text) }}</template></template
      ><template v-else>original message unavailable</template></span
    ></span
  >
</template>

<script setup lang="ts">
import { computed } from 'vue';
import NickRef from './NickRef.vue';
import { replyExcerpt } from '../../utils/replyText.js';
import { quoteMarks, type QuotedLine, type ReplyParent } from '../../../../shared/replies.js';

const props = defineProps<{
  // Null: unavailable (gone, never held, or from someone ignored).
  parent: QuotedLine | null;
  // For the author's display name (#607); a search result can come from a
  // network other than the open one.
  networkId?: number | null;
  // Clicks fall through to the enclosing row.
  static?: boolean;
}>();

const emit = defineEmits<{ jump: [parent: ReplyParent] }>();

const live = computed(() => !!props.parent && !props.static);

const marks = computed(() => quoteMarks(props.parent?.type));

// Non-static, the quote swallows clicks even with nothing to jump to.
function onClick(e: MouseEvent): void {
  if (props.static) return;
  e.stopPropagation();
  if (props.parent) emit('jump', props.parent);
}

function onKey(e: KeyboardEvent): void {
  if (props.static) return;
  e.preventDefault();
  e.stopPropagation();
  if (props.parent) emit('jump', props.parent);
}
</script>

<style scoped>
.reply-quote {
  display: block;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--fg);
  font-style: italic;
  opacity: var(--quote-fade);
  cursor: pointer;
}
.reply-quote:not(.missing):not(.static):hover {
  opacity: 0.8;
}
.reply-quote.missing {
  cursor: default;
}
.reply-quote.static {
  cursor: inherit;
}
.reply-mark {
  margin-right: 1ch;
  /* Upright in the italic line: a slanted corner stops lining up. */
  font-style: normal;
  /* Relative, so the nudge doesn't change the line's height. */
  position: relative;
  top: -3px;
}
</style>
