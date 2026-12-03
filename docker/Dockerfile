FROM openclaw/base:latest

COPY extensions/slu2-agent /opt/openclaw/extensions/slu2-agent
WORKDIR /opt/openclaw/extensions/slu2-agent
RUN npm install --production

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

WORKDIR /opt/openclaw
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "index.js"]
