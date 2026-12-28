import {
  memo, useEffect, useMemo, useRef, useState,
} from '../../lib/teact/teact';

import type {
  ApiFormattedText, ApiMessage, ApiStory,
} from '../../api/types';
import type { ObserveFn } from '../../hooks/useIntersectionObserver';
import type { ThreadId } from '../../types';
import type { PreviewEntity } from '../../types/preview';
import { ApiMessageEntityTypes } from '../../api/types';

import { getIsGpuCanvasAvailable } from '../../lib/gpuCanvas/gpuCanvas';
import { extractMessageText } from '../../global/helpers';
import buildClassName from '../../util/buildClassName';
import {
  hasCyrillic, isTranslationCached, queueAutoTranslation, translateWithFallback,
} from '../../util/customTranslate';
import { renderTextWithEntities } from './helpers/renderTextWithEntities';

import useDerivedState from '../../hooks/useDerivedState';
import useLang from '../../hooks/useLang';
import useLastCallback from '../../hooks/useLastCallback';
import useSyncEffect from '../../hooks/useSyncEffect';
import useUniqueId from '../../hooks/useUniqueId';

import Button from '../ui/Button';
import Spinner from '../ui/Spinner';
import SharedCanvas from './SharedCanvas';
import TypingWrapper from './TypingWrapper';

import styles from './MessageText.module.scss';

interface OwnProps {
  messageOrStory: ApiMessage | ApiStory;
  shouldAutoTranslateCustom?: boolean;
  className?: string;
  threadId?: ThreadId;
  forcedText?: ApiFormattedText;
  emojiSize?: number;
  isProtected?: boolean;
  observeIntersectionForLoading?: ObserveFn;
  observeIntersectionForPlaying?: ObserveFn;
  withTranslucentThumbs?: boolean;
  shouldRenderAsHtml?: boolean;
  forcePlayback?: boolean;
  isInSelectMode?: boolean;
  canBeEmpty?: boolean;
  maxTimestamp?: number;
  shouldAnimateTyping?: boolean;
  noInitialTypingAnimation?: boolean;
  canAnimateTextStreaming?: boolean;
  onTypingAnimationEnd?: NoneToVoidFunction;
}

const MIN_CUSTOM_EMOJIS_FOR_SHARED_CANVAS = 3;

function MessageText({
  messageOrStory,
  shouldAutoTranslateCustom,
  className,
  forcedText,
  emojiSize,
  isProtected,
  observeIntersectionForLoading,
  observeIntersectionForPlaying,
  withTranslucentThumbs,
  shouldRenderAsHtml,
  forcePlayback,
  isInSelectMode,
  canBeEmpty,
  maxTimestamp,
  threadId,
  shouldAnimateTyping,
  noInitialTypingAnimation,
  canAnimateTextStreaming,
  onTypingAnimationEnd,
}: OwnProps) {
  const textCacheBusterRef = useRef(0);

  const lang = useLang();

  const extractedText = extractMessageText(messageOrStory);
  const { text, entities } = forcedText || extractedText || {};
  const translationSourceText = extractedText?.text || text;
  const messageChatId = 'chatId' in messageOrStory ? messageOrStory.chatId : undefined;
  const [translation, setTranslation] = useState<{
    sourceText: string;
    text: string;
    provider: 'deepl' | 'gemini' | 'cache';
  }>();
  const [isTranslatingText, setIsTranslatingText] = useState<string>();
  const [translationErrorText, setTranslationErrorText] = useState<string>();
  const [visibleTranslationText, setVisibleTranslationText] = useState<string>();
  const canTranslateCustom = 'chatId' in messageOrStory && Boolean(translationSourceText) && !isInSelectMode;
  const isTranslating = isTranslatingText === translationSourceText;
  const isTranslationVisible = translation?.sourceText === translationSourceText
    && visibleTranslationText === translationSourceText;
  const hasTranslationError = translationErrorText === translationSourceText;

  const containerId = useUniqueId();

  useSyncEffect(() => {
    textCacheBusterRef.current += 1;
  }, [text, entities]);

  const canUseGpuCanvas = useDerivedState(getIsGpuCanvasAvailable) && !shouldRenderAsHtml;

  const withSharedCanvas = useMemo(() => (
    !shouldAnimateTyping && getShouldUseSharedCanvas(entities, canUseGpuCanvas)
  ), [entities, shouldAnimateTyping, canUseGpuCanvas]);
  const isGpuCanvas = withSharedCanvas && canUseGpuCanvas;

  const renderText = useLastCallback((t: ApiFormattedText) => {
    return renderTextWithEntities({
      text: t.text,
      entities: t.entities,
      emojiSize,
      shouldRenderAsHtml,
      containerId,
      isProtected,
      observeIntersectionForLoading,
      observeIntersectionForPlaying,
      withTranslucentThumbs,
      cacheBuster: textCacheBusterRef.current.toString(),
      forcePlayback,
      isInSelectMode,
      maxTimestamp,
      chatId: 'chatId' in messageOrStory ? messageOrStory.chatId : undefined,
      messageId: messageOrStory.id,
      threadId,
    });
  });

  const handleTranslateCustom = useLastCallback(async () => {
    const messageText = translationSourceText || '';
    if (translation?.sourceText === messageText) {
      setVisibleTranslationText(messageText);
      return;
    }

    setIsTranslatingText(messageText);
    setTranslationErrorText(undefined);

    try {
      const result = await translateWithFallback(messageText, 'EN');
      setTranslation({ sourceText: messageText, ...result });
      setVisibleTranslationText(messageText);
    } catch {
      setTranslationErrorText(messageText);
    } finally {
      setIsTranslatingText((currentText) => (currentText === messageText ? undefined : currentText));
    }
  });

  useEffect(() => {
    if (
      !shouldAutoTranslateCustom || !messageChatId || !translationSourceText
      || !hasCyrillic(translationSourceText) || isTranslationCached(translationSourceText, 'EN')
    ) {
      return undefined;
    }

    let shouldApplyResult = true;
    setIsTranslatingText(translationSourceText);
    setTranslationErrorText(undefined);

    void queueAutoTranslation(messageChatId, translationSourceText, 'EN', () => shouldApplyResult).then((result) => {
      if (result && shouldApplyResult) {
        setTranslation({ sourceText: translationSourceText, ...result });
        setVisibleTranslationText(translationSourceText);
      }
    }).catch(() => {
      if (shouldApplyResult) {
        setTranslationErrorText(translationSourceText);
      }
    }).finally(() => {
      if (shouldApplyResult) {
        setIsTranslatingText((currentText) => (
          currentText === translationSourceText ? undefined : currentText
        ));
      }
    });

    return () => {
      shouldApplyResult = false;
    };
  }, [messageChatId, shouldAutoTranslateCustom, translationSourceText]);

  if (!text && !canBeEmpty) {
    return <span className="content-unsupported">{lang('MessageUnsupported')}</span>;
  }

  const textToRender: ApiFormattedText = {
    text: text || '',
    entities,
  };
  const shouldRenderTypingPlaceholder = !('previousLocalId' in messageOrStory) || !messageOrStory.previousLocalId;

  if (shouldAnimateTyping) {
    return (
      <TypingWrapper
        formattedText={textToRender}
        renderText={renderText}
        shouldAnimateMask={canAnimateTextStreaming}
        noInitialAnimation={noInitialTypingAnimation}
        shouldRenderPlaceholder={shouldRenderTypingPlaceholder}
        onCompleted={onTypingAnimationEnd}
        completionKey={messageOrStory.id}
      />
    );
  }

  const content = (
    <span className={buildClassName('message-text-content', className)}>{renderText(textToRender)}</span>
  );

  const renderedContent = withSharedCanvas
    ? (
      <SharedCanvas isGpu={isGpuCanvas} contentKey={textCacheBusterRef.current}>
        {content}
      </SharedCanvas>
    ) : content;

  return (
    <>
      {renderedContent}
      {canTranslateCustom && (
        <div className={styles.root}>
          {!isTranslationVisible && (
            <Button
              className={styles.toggle}
              color="gray"
              isText
              isNestedControl
              shouldStopPropagation
              disabled={isTranslating}
              onClick={handleTranslateCustom}
            >
              {lang('CustomTranslationTranslate')}
            </Button>
          )}
          {isTranslating && (
            <span className={styles.status} role="status">
              <Spinner className={styles.spinner} color="gray" />
              {lang('CustomTranslationLoading')}
            </span>
          )}
          {hasTranslationError && <span className={styles.error}>{lang('CustomTranslationFailed')}</span>}
          {isTranslationVisible && translation && (
            <div className={styles.translation}>
              <div className={styles.translationHeader}>
                <span className={styles.provider}>{translation.provider}</span>
                <Button
                  className={styles.toggle}
                  color="gray"
                  isText
                  isNestedControl
                  shouldStopPropagation
                  onClick={() => setVisibleTranslationText(undefined)}
                >
                  {lang('CustomTranslationHide')}
                </Button>
              </div>
              <div className={styles.translationText} dir="auto">{translation.text}</div>
            </div>
          )}
        </div>
      )}
    </>
  );
}

export function getShouldUseSharedCanvas(entities: PreviewEntity[] | undefined, canUseGpuCanvas: boolean) {
  const customEmojisCount = countCustomEmojis(entities);
  if (canUseGpuCanvas) {
    return customEmojisCount >= MIN_CUSTOM_EMOJIS_FOR_SHARED_CANVAS || hasSpoilers(entities);
  }

  return customEmojisCount >= MIN_CUSTOM_EMOJIS_FOR_SHARED_CANVAS
    && !hasSpoileredCustomEmojis(entities);
}

function countCustomEmojis(entities?: PreviewEntity[]) {
  return entities?.filter((entity) => entity.type === ApiMessageEntityTypes.CustomEmoji).length || 0;
}

function hasSpoilers(entities?: PreviewEntity[]) {
  return Boolean(entities?.some((entity) => entity.type === ApiMessageEntityTypes.Spoiler));
}

function hasSpoileredCustomEmojis(entities?: PreviewEntity[]) {
  const spoilers = entities?.filter((entity) => entity.type === ApiMessageEntityTypes.Spoiler);
  if (!spoilers?.length) {
    return false;
  }

  return Boolean(entities?.some((entity) => {
    if (entity.type !== ApiMessageEntityTypes.CustomEmoji) {
      return false;
    }

    return spoilers.some((spoiler) => {
      return entity.offset >= spoiler.offset
        && entity.offset + entity.length <= spoiler.offset + spoiler.length;
    });
  }));
}

export default memo(MessageText);
