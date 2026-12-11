'use strict';

function ratingStandardUrl(target) {
  const path = '/api/rating/standard';
  if ('key' in target) return target.key ? path + '?key=' + encodeURIComponent(target.key) : path;
  return path + '?profileId=' + encodeURIComponent(target.profileId) + '&version=' + encodeURIComponent(target.version);
}

if (typeof module !== 'undefined') module.exports = { ratingStandardUrl };
