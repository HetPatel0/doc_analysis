FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

# Create a non-root user to run the API process.
RUN groupadd --system bookify && useradd --system --gid bookify --home-dir /app bookify

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY --chown=bookify:bookify . ./
RUN chmod +x start_prod.sh

USER bookify

EXPOSE 8000

CMD ["bash", "start_prod.sh"]
