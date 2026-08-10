// ==========================================
// api.js - Motor de Comunicación con Jikan API
// ==========================================

const BASE_URL = 'https://api.jikan.moe/v4';
const ANILIST_URL = 'https://graphql.anilist.co';

// Controlador global para cancelar peticiones de datos superpuestas
let currentDataController = null;

/**
 * Función base para peticiones con Timeout (10s) y Cancelación
 * @param {string} endpoint - Ruta de la API
 * @param {boolean} cancelPrevious - Si debe cancelar la petición anterior en curso
 */
async function jikanFetch(endpoint, cancelPrevious = true) {
    if (cancelPrevious && currentDataController) {
        currentDataController.abort(); // Cancelamos la anterior
    }

    const controller = new AbortController();
    if (cancelPrevious) currentDataController = controller;

    // Timeout estricto de 10 segundos
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    try {
        const response = await fetch(`${BASE_URL}${endpoint}`, { signal: controller.signal });

        if (!response.ok) {
            if (response.status === 429) throw new Error("Demasiadas peticiones. Jikan API está saturada. Intenta en un momento.");
            throw new Error(`Error del servidor: ${response.status}`);
        }

        const data = await response.json();
        return data.data;

    } catch (error) {
        if (error.name === 'AbortError') {
            console.warn(`Petición abortada: ${endpoint}`);
            throw new Error("La petición tardó demasiado o fue cancelada por una nueva acción.");
        }
        throw error;
    } finally {
        clearTimeout(timeoutId);
    }
}

// ==========================================
// Respaldo de búsqueda con AniList (GraphQL)
// ==========================================

const ANILIST_SEARCH_QUERY = `
    query ($search: String, $genre: String, $idMal: Int, $sort: [MediaSort], $perPage: Int) {
        Page(perPage: $perPage) {
            media(search: $search, genre: $genre, idMal: $idMal, type: ANIME, sort: $sort) {
                id
                idMal
                title { romaji english }
                coverImage { large }
                averageScore
                episodes
                status
                genres
                description
                startDate { year }
            }
        }
    }
`;

function stripHtml(html) {
    if (!html) return '';
    return new DOMParser().parseFromString(html, 'text/html').body.textContent || '';
}

// Traduce la forma de AniList a la forma de Jikan para reutilizar los componentes
function toJikanShape(media) {
    const title = media.title || {};
    const cover = media.coverImage || {};
    const statusMap = {
        RELEASING: 'Currently Airing',
        NOT_YET_RELEASED: 'Not Yet Aired',
        HIATUS: 'On Hiatus',
        CANCELLED: 'Cancelled',
        FINISHED: 'Finished Airing'
    };
    return {
        mal_id: media.idMal,
        title: title.romaji || title.english || 'Sin título',
        title_english: title.english || null,
        images: { jpg: { image_url: cover.large, large_image_url: cover.large } },
        score: media.averageScore ? Number((media.averageScore / 10).toFixed(2)) : null,
        episodes: media.episodes,
        status: statusMap[media.status] || media.status || null,
        genres: (media.genres || []).map(name => ({ mal_id: null, name })),
        synopsis: stripHtml(media.description),
        year: media.startDate?.year || null,
        source: 'anilist'
    };
}

async function anilistFetch(variables, perPage = 20) {
    if (currentDataController) currentDataController.abort();
    const controller = new AbortController();
    currentDataController = controller;

    const timeoutId = setTimeout(() => controller.abort(), 10000);

    try {
        const response = await fetch(ANILIST_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({
                query: ANILIST_SEARCH_QUERY,
                variables: { ...variables, perPage }
            }),
            signal: controller.signal
        });

        if (!response.ok) throw new Error(`Error del servidor de respaldo: ${response.status}`);

        const json = await response.json();
        const mediaList = json.data?.Page?.media || [];

        // Filtramos títulos sin idMal: el detalle se resuelve con la API de Jikan por MAL id
        return mediaList.filter(m => m.idMal).map(toJikanShape);
    } catch (error) {
        if (error.name === 'AbortError') {
            console.warn('Petición AniList abortada');
            throw new Error('La petición tardó demasiado o fue cancelada por una nueva acción.');
        }
        throw error;
    } finally {
        clearTimeout(timeoutId);
    }
}

export const AnimeService = {
    // Trae los animes más populares
    getTop: async () => {
        try {
            return await jikanFetch('/top/anime?limit=12', true);
        } catch (error) {
            if (error.message.includes('cancelada')) throw error;
            console.warn('Top Jikan no disponible, usando AniList como respaldo:', error.message);
            return anilistFetch({ sort: ['POPULARITY_DESC'] }, 12);
        }
    },

    // Búsqueda combinada (texto + género)
    search: async (query, genreId, genreName = '') => {
        let url = `/anime?limit=20&order_by=score&sort=desc`;
        if (query) url += `&q=${encodeURIComponent(query)}`;
        if (genreId) url += `&genres=${genreId}`;

        try {
            return await jikanFetch(url, true);
        } catch (error) {
            if (error.message.includes('cancelada')) throw error;
            console.warn('Búsqueda Jikan no disponible, usando AniList como respaldo:', error.message);
            return anilistFetch({ search: query || null, genre: genreName || null, sort: ['SCORE_DESC'] });
        }
    },

    // Detalle completo de un anime
    getById: async (id) => {
        try {
            return await jikanFetch(`/anime/${id}/full`, true);
        } catch (error) {
            if (error.message.includes('cancelada')) throw error;
            console.warn('Detalle Jikan no disponible, usando AniList como respaldo:', error.message);
            const results = await anilistFetch({ idMal: id, sort: ['SCORE_DESC'] }, 1);
            if (results.length === 0) throw new Error('No se encontró el anime solicitado.');
            return results[0];
        }
    },

    // Lista de géneros (No cancela otras peticiones principales porque es de configuración)
    getGenres: () => jikanFetch('/genres/anime', false)
};