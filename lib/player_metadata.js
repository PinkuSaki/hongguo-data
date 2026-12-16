// 仅投影公开剧集元数据。请求上下文、播放凭据、评论正文和评论者资料不能进发布包。
const scalar = (value) => ['string', 'boolean', 'number'].includes(typeof value) && (typeof value !== 'number' || Number.isFinite(value));

function pick(source, keys) {
  const data = {};
  for (const key of keys) {
    const value = source?.[key];
    if (scalar(value)) {
      if (key.endsWith('_id') || key === 'itemId' || key === 'seriesId' || key === 'vid') {
        if (typeof value === 'number' && !Number.isSafeInteger(value)) continue;
        data[key] = String(value);
      } else data[key] = value;
    }
  }
  return data;
}

function optionalObject(source, keys) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  return pick(source, keys);
}

function rows(source, keys) {
  if (!Array.isArray(source)) return undefined;
  return source.map(item => pick(item, keys)).filter(item => Object.keys(item).length);
}

// 规范化时固定键顺序。旧卡片没有此字段，必须维持原字节和增量基线哈希。
export function normalizeMetadata(m) {
  if (m === undefined) return undefined;
  if (m?.version !== 1) throw new Error('未知的剧集元数据版本');
  const info = {
    version: 1,
    ...pick(m, ['captured_at', 'first_visible_time', 'accessible_episode_cnt', 'pay_type',
      'episode_right_text', 'record_number']),
    series_episode_info: optionalObject(m.series_episode_info, ['episode_cnt', 'episode_total_cnt', 'series_status']),
    season_info: optionalObject(m.season_info, ['series_group_id', 'season_id', 'season_name', 'season_number']),
    celebrities: rows(m.celebrities, ['celebrity_id', 'nickname', 'name', 'celebrity_name', 'avatar', 'sub_title', 'is_label']),
    vid_list: Array.isArray(m.vid_list)
      ? m.vid_list.filter(v => typeof v === 'string' || Number.isSafeInteger(v)).map(String) : undefined,
    series_social_info: optionalObject(m.series_social_info, ['series_favorite_count', 'series_like_count',
      'rating', 'rating_count', 'rank_label', 'heat', 'review_count']),
    episode: optionalObject(m.episode, ['vid', 'episode_like_count', 'review_count', 'available', 'seriesId',
      'itemId', 'posterUrl', 'durationSeconds', 'width', 'height']),
    episode_summaries: rows(m.episode_summaries, ['episode', 'episode_id', 'episode_idx', 'episode_index',
      'episode_number', 'episode_title', 'episode_summary', 'vid', 'item_id', 'title', 'summary', 'index']),
    categories: rows(m.categories, ['name', 'href']),
  };
  for (const key of Object.keys(info)) if (info[key] === undefined) delete info[key];
  return info;
}

export function playerMetadata(payload) {
  const series = payload.seriesSocialInfo;
  const episode = payload.episodeSocialInfo;
  return normalizeMetadata({
    ...payload.seriesDetail,
    version: 1,
    captured_at: new Date().toISOString(),
    series_social_info: series && {
      ...series, heat: series.hot_score_data?.score, review_count: series.reviews?.total_count,
    },
    episode: {
      ...payload.publicVideoSeo,
      vid: payload.vid,
      episode_like_count: episode?.episode_like_count,
      review_count: episode?.reviews?.total_count,
    },
    episode_summaries: payload.episodeSummaries,
    categories: payload.categoryLinks,
  });
}
