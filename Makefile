.PHONY: install

install:
	sudo ./lunarreturns-install.sh
	sudo journalctl -u lunarreturns.service -f
