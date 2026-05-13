FROM python:3.12-alpine
RUN pip install --no-cache-dir aiohttp==3.10.10
COPY proxy.py /app/proxy.py
WORKDIR /app
EXPOSE 80
CMD ["python", "proxy.py"]
