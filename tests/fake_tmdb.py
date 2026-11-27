from br2lb.models import MovieDetails, SearchHit
from br2lb.tmdb import TMDbNotFound


class FakeTMDb:
    def __init__(self):
        self.movies: dict[int, MovieDetails] = {}
        self.by_query: dict[tuple[str, int | None], list[SearchHit]] = {}
        self.search_calls: list[tuple[str, int | None]] = []
        self.movie_calls: list[int] = []

    def add(self, movie: MovieDetails, queries: list[tuple[str, int | None]], votes: int = 1000):
        self.movies[movie.tmdb_id] = movie
        hit = SearchHit(
            movie.tmdb_id,
            movie.title,
            movie.original_title,
            movie.year,
            votes,
        )
        for query, year in queries:
            self.by_query.setdefault((query.casefold(), year), []).append(hit)

    def search_movie(self, query: str, year: int | None) -> list[SearchHit]:
        self.search_calls.append((query, year))
        return list(self.by_query.get((query.casefold(), year), []))

    def get_movie(self, tmdb_id: int) -> MovieDetails:
        self.movie_calls.append(tmdb_id)
        try:
            return self.movies[tmdb_id]
        except KeyError as exc:
            raise TMDbNotFound(str(tmdb_id)) from exc
